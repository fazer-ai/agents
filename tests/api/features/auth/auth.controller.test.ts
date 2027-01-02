import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import config from "@/config";
import { parseSentryDsn } from "@/lib/sentry-dsn";
import {
  mockCount,
  mockCreate,
  mockFindFirst,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

setupPrismaMock();

// Drive the real setup state machine via its exported helpers instead of
// mocking it: Bun's mock.module is process-global, so a partial mock here would
// leak into setup.service.test.ts (which needs the real module).
const { authController } = await import("@/api/features/auth/auth.controller");
const { completeSetup, initSetupState } = await import(
  "@/api/features/auth/setup.service"
);

const createTestClient = () => {
  const app = new Elysia().use(authController);
  return treaty(app);
};

describe("authController", () => {
  // `config` is a process-global singleton imported across test files in
  // a single Bun process, so any mutation that escapes this file would leak to
  // others (order-dependent contamination). Snapshot once and restore on exit.
  const originalSignupEnabled = config.signupEnabled;
  const originalSetupTokenRequired = config.setupTokenRequired;

  beforeAll(() => {
    config.signupEnabled = true;
    config.setupTokenRequired = false;
  });

  afterAll(() => {
    config.signupEnabled = originalSignupEnabled;
    config.setupTokenRequired = originalSetupTokenRequired;
  });

  beforeEach(() => {
    resetPrismaMocks();
    // NOTE: Default to "setup done, signup open, no token needed" so the
    // existing happy-path tests pass the gates; tests override as needed.
    config.signupEnabled = true;
    config.setupTokenRequired = false;
    completeSetup();
  });

  describe("POST /auth/setup", () => {
    test("creates the initial admin and completes setup", async () => {
      await initSetupState(); // no users → setup required
      mockCount.mockResolvedValueOnce(0);
      mockCreate.mockResolvedValueOnce({
        ...mockUser,
        tenantId: null,
        role: "SUPER_ADMIN",
      });

      const api = createTestClient();
      const response = await api.auth.setup.post({
        email: "admin@example.com",
        password: "password123",
      });

      expect(response.status).toBe(200);
      expect(response.data?.user?.role).toBe("SUPER_ADMIN");
    });

    test("returns 409 when setup is already complete", async () => {
      // beforeEach already marked setup complete.
      const api = createTestClient();
      const response = await api.auth.setup.post({
        email: "admin@example.com",
        password: "password123",
      });

      expect(response.status).toBe(409);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("returns 401 for an invalid or missing setup token", async () => {
      config.setupTokenRequired = true;
      await initSetupState(); // generates a token we do not pass

      const api = createTestClient();
      const response = await api.auth.setup.post({
        email: "admin@example.com",
        password: "password123",
        token: "wrong-token",
      });

      expect(response.status).toBe(401);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("returns 409 when a concurrent request already created the admin", async () => {
      await initSetupState();
      // NOTE: createInitialAdmin sees a non-empty table under the advisory lock
      // and throws SetupAlreadyCompleteError.
      mockCount.mockResolvedValueOnce(1);

      const api = createTestClient();
      const response = await api.auth.setup.post({
        email: "admin@example.com",
        password: "password123",
      });

      expect(response.status).toBe(409);
    });

    test("validates password minimum length (returns 422)", async () => {
      await initSetupState();

      const api = createTestClient();
      const response = await api.auth.setup.post({
        email: "admin@example.com",
        password: "short",
      });

      expect(response.status).toBe(422);
    });
  });

  describe("POST /auth/signup", () => {
    test("creates a new user successfully", async () => {
      mockFindFirst.mockResolvedValueOnce(null);
      mockCreate.mockResolvedValueOnce(mockUser);

      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "newuser@example.com",
        password: "password123",
      });

      expect(response.status).toBe(200);
      expect(response.data).toHaveProperty("user");
      expect(response.data?.user).toMatchObject({
        id: mockUser.id.toString(),
        email: mockUser.email,
        role: mockUser.role,
      });
    });

    test("returns 400 for duplicate email", async () => {
      mockFindFirst.mockResolvedValueOnce(mockUser);

      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "existing@example.com",
        password: "password123",
      });

      expect(response.status).toBe(400);
      expect(response.error?.value).toHaveProperty(
        "error",
        "Email already in use",
      );
      // NOTE: the refusal names the input: the signup form has two boxes and only one can be fixed.
      // Built by hand in the controller rather than raised as an AppError, so `refusalBody` never sees it.
      expect(response.error?.value).toHaveProperty("field", "email");
    });

    test("validates email format (returns 422)", async () => {
      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "invalid-email",
        password: "password123",
      });

      expect(response.status).toBe(422);
    });

    test("validates password minimum length (returns 422)", async () => {
      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "test@example.com",
        password: "short",
      });

      expect(response.status).toBe(422);
    });

    test("returns 403 when public signup is disabled", async () => {
      config.signupEnabled = false;

      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "user@example.com",
        password: "password123",
      });

      expect(response.status).toBe(403);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("returns 403 while first-run setup is still pending", async () => {
      await initSetupState();

      const api = createTestClient();
      const response = await api.auth.signup.post({
        email: "user@example.com",
        password: "password123",
      });

      expect(response.status).toBe(403);
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  describe("POST /auth/login", () => {
    test("logs in with valid credentials", async () => {
      const hashedPassword = await Bun.password.hash("password123", {
        algorithm: "bcrypt",
        cost: 4,
      });
      const userWithHash = { ...mockUser, passwordHash: hashedPassword };

      mockFindFirst.mockResolvedValueOnce(userWithHash);

      const api = createTestClient();
      const response = await api.auth.login.post({
        email: "test@example.com",
        password: "password123",
      });

      expect(response.status).toBe(200);
      expect(response.data).toHaveProperty("user");
      expect(response.data?.user?.email).toBe(mockUser.email);
    });

    test("returns 401 for non-existent user", async () => {
      mockFindFirst.mockResolvedValueOnce(null);

      const api = createTestClient();
      const response = await api.auth.login.post({
        email: "nonexistent@example.com",
        password: "password123",
      });

      expect(response.status).toBe(401);
      expect(response.error?.value).toHaveProperty(
        "error",
        "Invalid email or password",
      );
    });

    test("returns 401 for wrong password", async () => {
      const hashedPassword = await Bun.password.hash("correctpassword", {
        algorithm: "bcrypt",
        cost: 4,
      });
      const userWithHash = { ...mockUser, passwordHash: hashedPassword };

      mockFindFirst.mockResolvedValueOnce(userWithHash);

      const api = createTestClient();
      const response = await api.auth.login.post({
        email: "test@example.com",
        password: "wrongpassword",
      });

      expect(response.status).toBe(401);
      expect(response.error?.value).toHaveProperty(
        "error",
        "Invalid email or password",
      );
    });
  });

  describe("GET /auth/me", () => {
    test("returns null user and providers when not authenticated", async () => {
      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data?.user).toBeNull();
      expect(response.data).toHaveProperty("providers");
    });

    test("says where the page's errors go, and null when reporting is off", async () => {
      const api = createTestClient();
      expect((await api.auth.me.get()).data?.errorReporting).toBeNull();
      const off = { ...config.errorReporting };
      config.errorReporting = {
        destination: parseSentryDsn("https://a1b2@errors.example.com/7"),
        release: "agents@1.2.3",
        environment: "staging",
      };
      try {
        expect((await api.auth.me.get()).data?.errorReporting).toEqual({
          dsn: "https://a1b2@errors.example.com/7",
          release: "agents@1.2.3",
          environment: "staging",
        });
      } finally {
        config.errorReporting = off;
      }
    });

    test("exposes setup and signup flags", async () => {
      config.setupTokenRequired = true;
      config.signupEnabled = false;
      await initSetupState();

      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        setupRequired: true,
        setupTokenRequired: true,
        signupEnabled: false,
      });
    });

    test("returns default flag values when setup is complete and signup is open", async () => {
      // beforeEach already left us in this state (signupEnabled=true,
      // setupTokenRequired=false, completeSetup()); the assertion guards
      // against a future regression that ties the flags to the request user
      // or otherwise breaks the boot-state plumbing.
      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        setupRequired: false,
        setupTokenRequired: false,
        signupEnabled: true,
      });
    });

    // The editor needs to know whether the per-agent audio check can do anything, and what "the
    // instance default" means. The address and the token never leave the server.
    test("says whether the audio detector runs, and its default mode, and nothing else about it", async () => {
      const original = { ...config.ttsCheck };
      try {
        config.ttsCheck.url = "http://detector.internal:9000";
        config.ttsCheck.mode = "shadow";
        config.ttsCheck.token = "detector-secret";
        const on = (await createTestClient().auth.me.get()).data;
        expect(on?.ttsCheck).toEqual({ configured: true, mode: "shadow" });
        expect(JSON.stringify(on)).not.toContain("detector.internal");
        expect(JSON.stringify(on)).not.toContain("detector-secret");
        config.ttsCheck.url = "";
        config.ttsCheck.mode = "off";
        const off = (await createTestClient().auth.me.get()).data;
        expect(off?.ttsCheck).toEqual({ configured: false, mode: "off" });
      } finally {
        Object.assign(config.ttsCheck, original);
      }
    });
  });

  describe("POST /auth/login with OAuth-only user", () => {
    test("returns 401 without leaking account type", async () => {
      const oauthOnlyUser = { ...mockUser, passwordHash: null };
      mockFindFirst.mockResolvedValueOnce(oauthOnlyUser);

      const api = createTestClient();
      const response = await api.auth.login.post({
        email: "test@example.com",
        password: "anypassword",
      });

      expect(response.status).toBe(401);
      expect(response.error?.value).toHaveProperty(
        "error",
        "Invalid email or password",
      );
    });
  });

  describe("POST /auth/logout", () => {
    test("logs out by expiring the current and the legacy session cookie", async () => {
      // Happy-dom drops `Cookie` from its Request and `Set-Cookie` from its Response, so the
      // request is Bun's and the cookies are read off the jar Elysia serializes.
      let jar: Record<string, unknown> | undefined;
      const app = new Elysia()
        .onAfterHandle(({ set }) => {
          jar = structuredClone(set.cookie);
        })
        .use(authController);
      const BunReq = (globalThis as unknown as { BunRequest: typeof Request })
        .BunRequest;
      const response = await app.handle(
        new BunReq("http://localhost/auth/logout", {
          method: "POST",
          headers: {
            cookie: "fazerai_auth_token=a; secretaria_v4_auth_token=b",
          },
        }),
      );

      expect(response.status).toBe(200);
      const expired = { value: "", maxAge: 0 };
      expect(jar?.fazerai_auth_token).toMatchObject(expired);
      expect(jar?.secretaria_v4_auth_token).toMatchObject(expired);
    });
  });
});
