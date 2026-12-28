import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import { Elysia } from "elysia";
import { authPlugin } from "@/api/lib/auth";
import { uploadedFile } from "@/api/lib/uploaded-file";
import {
  type MockUserEntity,
  mockFindUnique,
  mockUser,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

// The type an upload's service reads, through every route that takes a file: the client's label for
// the part is not what decides it when the name says what the file is.

setupPrismaMock();
const playground = await import("@/modules/playground/service");
const loaders = await import("@/modules/rag/loaders");
const company = await import("@/modules/documents/company");
const branding = await import("@/api/features/branding/branding.admin.service");

// Each service stops at its first line: what the route handed it is all that is read.
let received: { type: string; name?: string; bytes: string } | null = null;
const stop = async (file: File) => {
  received = {
    type: file.type,
    name: file.name,
    bytes: await file.text(),
  };
  throw new Error("stopped");
};
const spies = [
  spyOn(playground, "runPlaygroundTranscribe").mockImplementation((p) =>
    stop(p.file),
  ),
  spyOn(playground, "runPlaygroundAudioTurn").mockImplementation((p) =>
    stop(p.file),
  ),
  spyOn(playground, "runPlaygroundExtract").mockImplementation((p) =>
    stop(p.file),
  ),
  spyOn(playground, "runPlaygroundFileTurn").mockImplementation((p) =>
    stop(p.file),
  ),
  spyOn(loaders, "extractText").mockImplementation(async (f) => {
    received = {
      type: f.type,
      name: f.name,
      bytes: new TextDecoder().decode(f.bytes),
    };
    throw new Error("stopped");
  }),
  spyOn(company, "setCompanyLogo").mockImplementation((_ctx, f) =>
    stop(f as File),
  ),
  spyOn(branding, "setBrandingAsset").mockImplementation((_c, _k, _v, f) =>
    stop(f as File),
  ),
];
const server = (await import("@/app")).default;
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

async function tokenFor(user: MockUserEntity): Promise<string> {
  const res = await new Elysia()
    .use(authPlugin)
    .post("/mint", async ({ setAuthCookie }) => ({
      token: await setAuthCookie(user, user.passwordHash),
    }))
    .handle(new Request("http://localhost/mint", { method: "POST" }));
  return ((await res.json()) as { token: string }).token;
}
const BunReq = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

// happy-dom replaced both globals, and production has Bun's.
async function withBunFiles<T>(run: () => Promise<T>): Promise<T> {
  const dom = { Blob: globalThis.Blob, File: globalThis.File };
  globalThis.Blob = NativeBlob as unknown as typeof Blob;
  globalThis.File = NativeFile as unknown as typeof File;
  try {
    return await run();
  } finally {
    globalThis.Blob = dom.Blob;
    globalThis.File = dom.File;
  }
}

// The body is written by hand so the part's own `Content-Type` is the one under test.
async function upload(
  method: string,
  path: string,
  fileName: string,
  declared: string,
) {
  received = null;
  const user: MockUserEntity = {
    ...mockUser,
    role: path.startsWith("/v1/branding") ? "SUPER_ADMIN" : "TENANT_ADMIN",
  };
  mockFindUnique.mockImplementation(() => Promise.resolve(user));
  const token = await tokenFor(user);
  await withBunFiles(() =>
    server.handle(
      new BunReq(`http://localhost/api${path}`, {
        method,
        headers: {
          cookie: `fazerai_auth_token=${token}`,
          "content-type": "multipart/form-data; boundary=X",
        },
        body: `--X\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${declared}\r\n\r\nabc\r\n--X--\r\n`,
      }),
    ),
  );
  return received as { type: string; name?: string; bytes: string } | null;
}

describe("the type of an uploaded file", () => {
  test.each([
    ["POST", "/v1/agents/1/playground/audio/transcribe"],
    ["POST", "/v1/agents/1/playground/audio"],
    ["POST", "/v1/agents/1/playground/file/extract"],
    ["POST", "/v1/agents/1/playground/file"],
    ["POST", "/v1/knowledge/bases/1/documents/upload"],
    ["POST", "/v1/tenant-settings/company/logo"],
    ["PUT", "/v1/branding/asset/logo/dark"],
  ])(
    "%s %s reads it from the name, with the bytes and the name intact",
    async (method, path) => {
      expect(await upload(method, path, "Foto 1.JPG", "image/jpg")).toEqual({
        type: "image/jpeg",
        name: "Foto 1.JPG",
        bytes: "abc",
      });
    },
  );

  // The file as the parser hands it over, so the table does not depend on what a runtime does with the
  // part's label.
  test.each([
    // What the console sends for a recording: the codec is not part of the type a provider is given.
    ["recording.webm", "audio/webm;codecs=opus", "video/webm"],
    ["note.ogg", "application/ogg", "audio/ogg"],
    ["note.ogg", "", "audio/ogg"],
    // The name says nothing, so the client's word is all there is.
    ["note", "audio/ogg; codecs=opus", "audio/ogg"],
    ["photo.jfif", "image/jpeg", "image/jpeg"],
    // Neither says anything: no type, which the audio routes accept and a generic one they would not.
    ["note", "application/octet-stream", ""],
  ])("%s declared as %p is read as %p", async (name, declared, type) => {
    const file = await withBunFiles(async () =>
      uploadedFile(new File(["abc"], name, { type: declared })),
    );
    expect(file.type).toBe(type);
  });
});
