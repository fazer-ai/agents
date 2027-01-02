import { Elysia, t } from "elysia";
import * as jose from "jose";
import {
  changeUserPassword,
  createInitialAdmin,
  createUser,
  getAccountDetails,
  getPasswordHash,
  getTenantName,
  getUserByEmail,
  hashPassword,
  IncorrectPasswordError,
  isEmailDomainAllowed,
  listMembershipTenants,
  NoMembershipError,
  NoPasswordSetError,
  PasswordChangedConcurrentlyError,
  resolveDefaultTenantId,
  SetupAlreadyCompleteError,
  sessionUserOf,
  updateLastLogin,
  updateUserName,
  verifyPassword,
} from "@/api/features/auth/auth.service";
import {
  GoogleAdminLinkBlockedError,
  GoogleEmailDomainNotAllowedError,
  GoogleEmailNotVerifiedError,
  GoogleIdMismatchError,
  GoogleRegistrationDisabledError,
  upsertGoogleUser,
  verifyGoogleIdToken,
} from "@/api/features/auth/google.service";
import {
  completeSetup,
  isSetupRequired,
  isSetupTokenRequired,
  refreshSetupState,
  verifySetupToken,
} from "@/api/features/auth/setup.service";
import {
  acceptInvite,
  findValidInviteByToken,
  InviteAccountProofError,
  InviteEmailInUseError,
  InviteInvalidError,
  InvitePasswordRequiredError,
} from "@/api/features/invitations/invitation.service";
import {
  closeSessionSockets,
  closeUserSockets,
} from "@/api/features/realtime/realtime.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import {
  doc,
  errors,
  jsonResponse,
  NO_TENANT_SELECTOR,
  SESSION_ONLY,
} from "@/api/lib/openapi";
import { WS_CLOSE } from "@/api/lib/realtime";
import { requireSession } from "@/api/lib/step-up";
import config from "@/config";
import { dsnOf } from "@/lib/sentry-dsn";
import { armLedgerSums } from "@/modules/analytics/ledger-sums";

const baseAuthController = new Elysia({
  prefix: "/auth",
  tags: ["Auth"],
})
  .use(authPlugin)
  .post(
    "/setup",
    async ({ body, set, setAuthCookie }) => {
      // NOTE: Self-heal a stale `setupComplete=false` on this replica before
      // gating, so an operator routed to a stale instance gets a clean 409
      // (and a path off /setup on the frontend) instead of a permanent 401
      // from the local-token mismatch.
      await refreshSetupState();

      if (!isSetupRequired()) {
        set.status = 409;
        return {
          error: translate(
            "errors.setupAlreadyComplete",
            "Initial setup has already been completed",
          ),
        };
      }

      if (!verifySetupToken(body.token)) {
        set.status = 401;
        return {
          error: translate(
            "errors.invalidSetupToken",
            "Invalid or missing setup token",
          ),
        };
      }

      const passwordHash = await hashPassword(body.password);

      let user: Awaited<ReturnType<typeof createInitialAdmin>>["user"];
      let tenantId: bigint;
      try {
        ({ user, tenantId } = await createInitialAdmin({
          email: body.email,
          passwordHash,
          name: body.name?.trim() || null,
          companyName: body.companyName?.trim() || null,
        }));
      } catch (error) {
        if (error instanceof SetupAlreadyCompleteError) {
          completeSetup();
          set.status = 409;
          return {
            error: translate(
              "errors.setupAlreadyComplete",
              "Initial setup has already been completed",
            ),
          };
        }
        throw error;
      }

      completeSetup();
      armLedgerSums(tenantId);
      await setAuthCookie(user, passwordHash, { method: "password" });
      // NOTE: Log non-PII identifiers only. `userId` is stable and audit-
      // useful, `role` confirms this was the bootstrap-ADMIN path. The email
      // is recoverable from the DB by joining on userId if needed.
      logger.info(
        { userId: user.id.toString(), role: user.role },
        "Initial admin account created via first-run setup",
      );

      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenantId === null ? null : user.tenantId.toString(),
        },
        // NOTE: The SUPER_ADMIN's tenantId is null (fleet-level). Hand back the freshly created
        // tenant so the client can seed the active-tenant selector synchronously and avoid the
        // empty-dashboard first paint.
        defaultTenantId: tenantId.toString(),
      };
    },
    {
      body: t.Object({
        // NOTE: maxLength caps the unauthenticated body surface so a single
        // request can't pin an arbitrary amount of memory before validation
        // kicks in. Email cap matches RFC 5321; password cap is generous
        // (bcrypt truncates at 72 bytes regardless); name/token/company are bounded.
        email: t.String({
          format: "email",
          maxLength: 254,
          description: "Initial admin email address.",
        }),
        password: t.String({
          minLength: 8,
          maxLength: 256,
          description: "Initial admin password (minimum 8 characters).",
        }),
        name: t.Optional(
          t.String({
            maxLength: 200,
            description: "Optional admin display name.",
          }),
        ),
        companyName: t.Optional(
          t.String({
            maxLength: 200,
            description: "Optional company name used to seed the first tenant.",
          }),
        ),
        token: t.Optional(
          t.String({
            maxLength: 256,
            description:
              "Opaque setup token, required when SETUP_TOKEN_REQUIRED is enabled.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "First-run setup",
          "Creates the initial admin account during first-run setup and logs it in. Bypasses signup gates; only works while no users exist.",
        ),
        security: [],
      },
      response: errors(400, 401, 409, 422),
    },
  )
  .post(
    "/signup",
    async ({ body, set, setAuthCookie }) => {
      // NOTE: The first account can only be created via /setup (always ADMIN),
      // and public registration is opt-in via SIGNUP_ENABLED. Both gates return
      // the same generic 403 so this endpoint stays closed by default.
      if (isSetupRequired() || !config.signupEnabled) {
        set.status = 403;
        return {
          error: translate("errors.signupDisabled", "Sign-ups are disabled"),
        };
      }

      const { email, password } = body;

      // Look up the existing user first so users on a domain that was
      // later removed from ALLOWED_SIGNUP_DOMAINS still get the accurate
      // "email already in use" response instead of a misleading domain error.
      const existingUser = await getUserByEmail(email);
      if (existingUser) {
        set.status = 400;
        return {
          error: translate("errors.emailInUse", "Email already in use"),
          // NOTE: the one input the operator fixes, named the way every other refusal names one.
          // Built by hand here rather than raised as an AppError, so `refusalBody` never sees it.
          field: "email",
        };
      }

      if (!isEmailDomainAllowed(email)) {
        set.status = 400;
        return {
          error: translate(
            "errors.emailDomainNotAllowed",
            "Email domain is not allowed",
          ),
        };
      }

      // A self-signup user must join a tenant; with none provisioned, keep the
      // endpoint closed rather than create a tenant-less account.
      const tenantId = await resolveDefaultTenantId();
      if (tenantId === null) {
        set.status = 403;
        return {
          error: translate("errors.signupDisabled", "Sign-ups are disabled"),
        };
      }

      const passwordHash = await hashPassword(password);
      const user = await createUser(email, passwordHash, tenantId);

      await setAuthCookie(user, passwordHash, { method: "password" });

      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenantId === null ? null : user.tenantId.toString(),
        },
      };
    },
    {
      body: t.Object({
        email: t.String({
          format: "email",
          description: "New account email address.",
        }),
        password: t.String({
          minLength: 8,
          description: "New account password (minimum 8 characters).",
        }),
      }),
      detail: {
        ...doc(
          "Public sign-up",
          "Creates a new user account and logs it in. Disabled by default; requires SIGNUP_ENABLED and a domain allowed by ALLOWED_SIGNUP_DOMAINS.",
        ),
        security: [],
      },
      response: errors(400, 403, 422),
    },
  )
  .post(
    "/login",
    async ({ body, set, setAuthCookie }) => {
      const { email, password } = body;

      const row = await getUserByEmail(email);
      if (!row?.passwordHash) {
        set.status = 401;
        return {
          error: translate(
            "errors.invalidCredentials",
            "Invalid email or password",
          ),
        };
      }

      const isValidPassword = await verifyPassword(password, row.passwordHash);
      // A person with no tenant to enter gets the same answer as a wrong password, after the
      // password is checked: a distinct one would confirm the password to whoever guessed it.
      const user = isValidPassword ? sessionUserOf(row) : null;
      if (!user) {
        set.status = 401;
        return {
          error: translate(
            "errors.invalidCredentials",
            "Invalid email or password",
          ),
        };
      }

      await setAuthCookie(user, row.passwordHash, { method: "password" });
      void updateLastLogin(user.id).catch((error) => {
        logger.warn(
          { error, userId: user.id.toString() },
          "Failed to update last login",
        );
      });

      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenantId === null ? null : user.tenantId.toString(),
        },
      };
    },
    {
      body: t.Object({
        email: t.String({
          format: "email",
          description: "Account email address.",
        }),
        password: t.String({
          minLength: 8,
          description: "Account password (minimum 8 characters).",
        }),
      }),
      detail: {
        ...doc(
          "Password login",
          "Verifies email and password, sets the auth cookie, and returns the user. Returns 401 on invalid credentials.",
        ),
        security: [],
      },
      response: errors(400, 401, 422),
    },
  )
  .get(
    "/me",
    async ({ getAuthUser, extendSession }) => {
      const user = await getAuthUser();
      if (user && !user.isApiKey) await extendSession();
      const providers = config.googleOAuthEnabled
        ? { google: { clientId: config.googleClientId } }
        : {};
      // The non-super user's tenant name (for the header chip). SUPER_ADMIN shows the selected
      // tenant instead (resolved client-side from the tenant list), so it stays null here.
      const tenantName =
        user && user.tenantId !== null
          ? await getTenantName(user.tenantId)
          : null;

      // The SUPER_ADMIN (tenantId null) has no membership to default to. Hand back the first
      // accessible tenant so the client can seed the selector on first login/reload instead of
      // dead-ending on an empty state. A member always runs under a membership, so needs no seed.
      const defaultTenantId =
        user && user.role === "SUPER_ADMIN" && user.tenantId === null
          ? await resolveDefaultTenantId()
          : null;

      // Whether the account can change its password locally (false for Google-only users) — drives the
      // settings form vs the "you sign in with Google" note.
      const account = user ? await getAccountDetails(user.id) : null;
      const hasPassword = account?.hasPassword ?? false;

      // Every tenant the person belongs to, with the role held there. The console shows
      // its tenant selector when there is more than one; `tenantId` above is the one this request ran
      // under. Empty for the SUPER_ADMIN, who picks from the whole tenant list instead.
      const tenants =
        user?.memberships && user.role !== "SUPER_ADMIN"
          ? await listMembershipTenants(user.memberships)
          : [];

      const { destination, release, environment } = config.errorReporting;
      return {
        user: user
          ? {
              id: user.id.toString(),
              email: user.email,
              name: user.name,
              role: user.role,
              tenantId:
                user.tenantId === null ? null : user.tenantId.toString(),
              tenantName,
              hasPassword,
              googleLinked: account?.googleLinked ?? false,
              createdAt: account?.createdAt.toISOString() ?? null,
              tenants: tenants.map((m) => ({
                id: m.tenantId.toString(),
                name: m.name,
                role: m.role,
              })),
            }
          : null,
        providers,
        setupRequired: isSetupRequired(),
        setupTokenRequired: isSetupTokenRequired(),
        signupEnabled: config.signupEnabled,
        // Whether passkey sign-in is on (PASSKEYS_ENABLED). Off, the console shows no passkey anywhere.
        passkeysEnabled: config.passkeysEnabled,
        // Whether stdio MCP transport is enabled server-side (config.mcpStdioEnabled). Surfaced so the
        // MCP connection form can clearly flag a stdio server as inert when the operator has it off.
        mcpStdioEnabled: config.mcpStdioEnabled,
        // NOTE: whether this install runs the audio detector, and the mode an agent that never chose
        // one gets. The address and token stay server-side: the editor only needs to know
        // whether the per-agent choice can do anything, and what "the default" means.
        ttsCheck: {
          configured: config.ttsCheck.url !== "",
          mode: config.ttsCheck.mode,
        },
        // NOTE: the page sends its own errors (docs/error-reporting.md), and a DSN is public by design:
        // it only lets someone send. Null keeps the page from loading what sends them.
        errorReporting: destination
          ? { dsn: dsnOf(destination), release, environment }
          : null,
        defaultTenantId:
          defaultTenantId === null ? null : defaultTenantId.toString(),
      };
    },
    {
      detail: {
        ...doc(
          "Current session and auth state",
          "Returns the authenticated user (or null when anonymous) plus auth state flags: setupRequired, setupTokenRequired, signupEnabled, providers, and the default tenant id. Safe to call without a session. For a person in several tenants, `x-tenant-id` picks the membership whose tenant, name and role it returns.",
        ),
        // Optional authentication: anonymous or the session. The tenant header is declared because
        // it picks the membership the answer describes. `getAuthUser` also takes an API key here,
        // but the header picks nothing for one (a tenant key keeps its tenant, a fleet key reports
        // none), so Bearer is not offered.
        security: [{}, { sessionCookie: [] }],
        responses: {
          200: jsonResponse(
            "Session and auth state. `user` is null when anonymous; the flags describe setup, signup and provider availability.",
          ),
        },
      },
    },
  )
  .patch(
    "/me",
    async ({ body, set, getAuthUser }) => {
      const current = await getAuthUser();
      if (!current) {
        set.status = 401;
        return { error: translate("errors.unauthorized", "Unauthorized") };
      }
      // An API key's principal carries its creator's id for audit, not the creator's authority over
      // their own account: renaming a person is done by that person, from a session.
      requireSession(current);
      const user = await updateUserName(current.id, body.name.trim() || null);
      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: current.role,
        },
      };
    },
    {
      requireAuth: true,
      body: t.Object({
        name: t.String({
          maxLength: 100,
          description:
            "The display name. Blank clears it, and the console shows the email instead.",
        }),
      }),
      detail: {
        ...doc(
          "Update own profile",
          "Only the display name is editable. The email is the account's identity and the role is an admin decision. Refused (403) with an API key: the key's principal names its creator for audit and does not act as them on their own account.",
        ),
        ...SESSION_ONLY,
      },
      response: errors(401, 403, 422),
    },
  )
  // Change the authenticated user's own password (verify current, store new). Google-only accounts
  // get a 400 (no local password); a wrong current password is a 400 (not 401) so it doesn't trip
  // the client's session-expired handling.
  .patch(
    "/password",
    async ({ body, set, getAuthUser, setAuthCookie }) => {
      const user = await getAuthUser();
      if (!user) {
        set.status = 401;
        return { error: translate("errors.unauthorized", "Unauthorized") };
      }
      // Same boundary as the profile: a key names its creator for audit and does not act as them on
      // their own account.
      requireSession(user);
      let passwordHash: string;
      try {
        passwordHash = await changeUserPassword(
          user.id,
          body.currentPassword,
          body.newPassword,
        );
      } catch (error) {
        if (error instanceof PasswordChangedConcurrentlyError) {
          set.status = 409;
          return {
            error: translate(
              "errors.passwordChangedConcurrently",
              "The password was changed in another session. Sign in again and retry.",
            ),
          };
        }
        if (error instanceof NoPasswordSetError) {
          set.status = 400;
          return {
            error: translate(
              "errors.passwordChangeUnavailable",
              "Password change is not available for this account",
            ),
          };
        }
        if (error instanceof IncorrectPasswordError) {
          set.status = 400;
          return {
            error: translate(
              "errors.currentPasswordIncorrect",
              "Current password is incorrect",
            ),
            // The form has two password boxes and this refusal is about exactly one of them. Built by
            // hand here rather than raised as an AppError, so `refusalBody` never sees it.
            field: "currentPassword",
          };
        }
        throw error;
      }
      // NOTE: the new hash revoked every session of this account, this one included. The caller's own
      // cookie is re-signed so whoever made the change stays in. A change is not a sign-in, so the
      // new cookie carries no method and does not stand in for adding a passkey.
      await setAuthCookie(user, passwordHash, { continues: true });
      closeUserSockets(user.id, WS_CLOSE.CREDENTIALS_CHANGED);
      return { success: true };
    },
    {
      requireAuth: true,
      body: t.Object({
        currentPassword: t.String({
          minLength: 1,
          maxLength: 256,
          description:
            "The account's current password, verified before the change.",
        }),
        newPassword: t.String({
          minLength: 8,
          maxLength: 256,
          description: "The new password (minimum 8 characters).",
        }),
      }),
      detail: {
        ...doc(
          "Change own password",
          "Verifies the current password and stores a new one for the authenticated user, signing out every other session of the account. Returns 400 for Google-only accounts (no local password) or an incorrect current password, 403 with an API key (a session-only action), and 409 when another request changed the password first.",
        ),
        ...SESSION_ONLY,
        ...NO_TENANT_SELECTOR,
      },
      response: errors(400, 401, 403, 409, 422),
    },
  )
  // ── invitation acceptance (public: the invitee has no account yet) ──
  // Validate a token to pre-fill the accept form. Returns a generic 404 for any
  // missing/expired/used token so live tokens can't be distinguished.
  .get(
    "/invite",
    async ({ query, set }) => {
      const invite = await findValidInviteByToken(query.token);
      if (!invite) {
        set.status = 404;
        return {
          error: translate(
            "errors.inviteInvalid",
            "Invitation is invalid or has expired",
          ),
        };
      }
      return {
        invite: {
          email: invite.email,
          role: invite.role,
          existingAccount: invite.existingAccount,
        },
      };
    },
    {
      query: t.Object({
        token: t.String({
          minLength: 1,
          maxLength: 256,
          description: "Opaque invitation token from the invite link.",
        }),
      }),
      detail: {
        ...doc(
          "Validate invitation token",
          "Validates an invitation token and returns the invited email and role to pre-fill the accept form, and whether that email already has an account (then the form asks for its current password instead of a new one). Returns a generic 404 for any missing, expired, or used token.",
        ),
        security: [],
      },
      response: errors(400, 404, 422),
    },
  )
  // Consume the invite: join the invitee to the tenant (tenant + role bound to the invite row, never
  // the request) and auto-login. An email that already has an account gets a membership added to it,
  // proven by being signed in as that account or by its current password; otherwise the
  // account is created. Bypasses SIGNUP_ENABLED / ALLOWED_SIGNUP_DOMAINS BY DESIGN — an
  // invite is explicit authorization by an admin, like the /setup operator bypass.
  .post(
    "/accept-invite",
    async ({ body, set, setAuthCookie, getSessionIdentity }) => {
      let user: Awaited<ReturnType<typeof acceptInvite>>;
      // A signed-in session only proves WHICH person it is, so it is read without the tenant
      // selector: a membership removed while the page was open must not sign the invitee out here.
      const session = await getSessionIdentity();
      try {
        user = await acceptInvite({
          token: body.token,
          password: body.password,
          name: body.name?.trim() || null,
          session,
        });
      } catch (error) {
        if (error instanceof InviteAccountProofError) {
          set.status = 401;
          return {
            error: translate(
              "errors.inviteAccountProof",
              "This email already has an account: enter its current password",
            ),
            field: "password",
          };
        }
        if (error instanceof InvitePasswordRequiredError) {
          set.status = 422;
          return {
            error: translate(
              "errors.invitePasswordRequired",
              "Choose a password with at least 8 characters",
            ),
            field: "password",
          };
        }
        if (error instanceof InviteInvalidError) {
          set.status = 410;
          return {
            error: translate(
              "errors.inviteInvalid",
              "Invitation is invalid or has expired",
            ),
          };
        }
        if (error instanceof InviteEmailInUseError) {
          set.status = 409;
          return {
            error: translate("errors.emailInUse", "Email already in use"),
            field: "email",
          };
        }
        throw error;
      }
      // The same test `acceptInvite` applies before a password: when the session was the proof,
      // the re-issue is refused if a logout ended that session meanwhile.
      const provedBySession =
        session?.userId === user.id &&
        session.passwordHash === user.sessionPasswordHash;
      await setAuthCookie(
        user,
        user.sessionPasswordHash,
        provedBySession && session.sessionId
          ? { proofSessionId: session.sessionId }
          : {},
      );
      logger.info(
        { userId: user.id.toString(), role: user.role },
        "User account created via invitation",
      );
      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenantId === null ? null : user.tenantId.toString(),
        },
        // The tenant the invitation joined, which the console opens on. Separate from
        // `user.tenantId`, which is null for a fleet administrator.
        joinedTenantId:
          user.joinedTenantId === null ? null : user.joinedTenantId.toString(),
      };
    },
    {
      body: t.Object({
        token: t.String({
          minLength: 1,
          maxLength: 256,
          description: "Opaque invitation token from the invite link.",
        }),
        password: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 256,
            description:
              "Password for the new account (minimum 8 characters), or the current password of the account the invited email already has. Omit only when signed in as that account.",
          }),
        ),
        name: t.Optional(
          t.String({
            maxLength: 200,
            description: "Optional display name for the new account.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "Accept invitation",
          "Consumes an invitation token, joins the invitee to the invitation's tenant with its role and signs them in. An email with no account gets one with the given password, and an email that has one gets the membership, proven by the session or its current password. Signup gates do not apply.",
        ),
        security: [],
      },
      response: errors(
        400,
        [
          401,
          "The email already has an account, and neither the session nor `password` proves it is the caller's. Or the session ended during acceptance after the membership was saved, which consumes the invitation, so the invitee signs in normally.",
        ],
        [
          409,
          "The person already belongs to the tenant, or a fleet invitation's invitee is already a super admin.",
        ],
        [410, "The invitation is invalid or expired."],
        422,
      ),
    },
  )
  .post(
    "/logout",
    async ({ clearAuthCookie, endSession }) => {
      const ended = await endSession();
      // NOTE: a socket only checks its session when it opens, so the ones this session already
      // opened are closed here; one opening right now re-reads the session and finds it ended.
      if (ended) {
        closeSessionSockets(
          ended.userId,
          ended.sessionId,
          WS_CLOSE.UNAUTHORIZED,
        );
      }
      clearAuthCookie();
      return { success: true };
    },
    {
      detail: {
        ...doc(
          "Log out",
          "Ends the current session on the server, so a copy of its cookie is refused from now on, and clears the cookie. Other sessions of the same account stay signed in. Succeeds with no session or an invalid cookie, ending nothing.",
        ),
        security: [],
        responses: {
          200: jsonResponse(
            "The session was ended and the auth cookie cleared.",
            t.Object({ success: t.Literal(true) }),
          ),
          503: jsonResponse(
            "The session could not be recorded as ended (a transient database failure); the cookie was kept so the logout can be retried.",
          ),
        },
      },
    },
  );

const googleAuthController = baseAuthController.post(
  "/google",
  async ({ body, set, setAuthCookie }) => {
    try {
      const profile = await verifyGoogleIdToken(body.credential);
      const user = await upsertGoogleUser(profile);
      // NOTE: the proof here is the Google credential, so the session is signed under whatever
      // password the account holds now.
      await setAuthCookie(user, await getPasswordHash(user.id), {
        method: "google",
      });
      void updateLastLogin(user.id).catch((error) => {
        logger.warn(
          { error, userId: user.id.toString() },
          "Failed to update last login",
        );
      });

      return {
        user: {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenantId === null ? null : user.tenantId.toString(),
        },
      };
    } catch (error) {
      if (error instanceof GoogleEmailDomainNotAllowedError) {
        logger.warn({ error }, "Google sign-in rejected: domain blocked");
        set.status = 400;
        return {
          error: translate(
            "errors.emailDomainNotAllowed",
            "Email domain is not allowed",
          ),
        };
      }
      // NOTE: Distinct 403 (vs the generic 401 below) is safe here: this error
      // only fires on the new-account path, so it cannot leak whether an
      // existing account is present or how it is linked.
      if (error instanceof GoogleRegistrationDisabledError) {
        logger.warn({ error }, "Google sign-in rejected: registration closed");
        set.status = 403;
        return {
          error: translate("errors.signupDisabled", "Sign-ups are disabled"),
        };
      }
      // NOTE: GoogleEmailNotVerifiedError, GoogleIdMismatchError,
      // GoogleAdminLinkBlockedError, NoMembershipError, and jose's JWT/JWS verification failures
      // all map to a generic 401 so we don't leak whether an account exists,
      // how it is linked, or that it has elevated privileges.
      if (
        error instanceof GoogleEmailNotVerifiedError ||
        error instanceof GoogleIdMismatchError ||
        error instanceof GoogleAdminLinkBlockedError ||
        error instanceof NoMembershipError ||
        error instanceof jose.errors.JOSEError
      ) {
        logger.warn({ error }, "Google sign-in rejected");
        set.status = 401;
        return {
          error: translate(
            "errors.googleSignInFailed",
            "Google sign-in failed",
          ),
        };
      }
      // NOTE: Unexpected operational failures (Prisma, JWKS network, cookie
      // signing, etc.) bubble up so they surface as 5xx instead of getting
      // misreported as bad credentials.
      logger.error({ error }, "Unexpected error during Google sign-in");
      throw error;
    }
  },
  {
    body: t.Object({
      credential: t.String({
        minLength: 1,
        description:
          "Google Identity Services ID token (JWT credential) from the client.",
      }),
    }),
    detail: {
      ...doc(
        "Google sign-in",
        "Verifies a Google ID token and signs the user in, creating the account on first sign-in (subject to signup and domain gates). Returns 400 for a blocked domain, 403 when registration is closed, and a generic 401 for any other verification failure.",
      ),
      security: [],
    },
    response: errors(400, 401, 403, 422),
  },
);

// When Google OAuth is disabled, the `/google` route is not registered at
// all so schema validation never runs and Elysia returns its standard 404.
// The exported type is always the enabled-mode controller so that the
// generated treaty client keeps `auth.google.post(...)` available; the
// frontend already gates calls behind `providers.google`.
export const authController: typeof googleAuthController =
  config.googleOAuthEnabled
    ? googleAuthController
    : (baseAuthController as unknown as typeof googleAuthController);
