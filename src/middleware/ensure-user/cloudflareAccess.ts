import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { AppError } from "@/server/lib/errors";
import { getValidatedTeamDomain, verifyAccessToken } from "./accessToken";
import { classifyAccessVerificationError } from "./accessTokenErrors";
import {
  resolveSharedWorkspaceContext,
  resolveSharedWorkspaceOwnerContext,
} from "./delegated";
import type { EnsuredUserContext } from "./types";

async function verifyAccessRequest(headers: Headers): Promise<JWTPayload> {
  const teamDomain = env.TEAM_DOMAIN
    ? getValidatedTeamDomain(env.TEAM_DOMAIN)
    : null;
  const policyAud = env.POLICY_AUD?.trim() || null;

  if (!teamDomain || !policyAud) {
    const missing = [
      teamDomain ? null : "TEAM_DOMAIN",
      policyAud ? null : "POLICY_AUD",
    ]
      .filter(Boolean)
      .join(" and ");
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      `Missing Cloudflare Access configuration: set ${missing} on the deployment. See docs/SELF_HOSTING_CLOUDFLARE.md.`,
    );
  }

  const token = headers.get("cf-access-jwt-assertion");

  if (!token) {
    // With Access enabled in front of the deployment, every request carries
    // this header — its absence means Access is not actually protecting the
    // route, which is a setup problem, not a signed-out user.
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      "No Cloudflare Access token on the request. Cloudflare Access is not enabled in front of this deployment — add an Access application covering this hostname in Zero Trust, or set AUTH_MODE=local_noauth if you intend to run without auth on a private network.",
    );
  }

  // Only the token verification itself is classified — anything thrown past
  // this block (user resolution, DB access) is an app fault, and classifying
  // it here would mislabel a DB outage as an auth-config problem.
  let payload: JWTPayload;
  try {
    payload = await verifyAccessToken(token, {
      teamDomain,
      audience: policyAud,
    });
  } catch (error) {
    // The classified AppError carries operator guidance; log the raw jose
    // error too, since it is the only place the underlying cause survives.
    console.error("Cloudflare Access token verification failed:", error);

    throw classifyAccessVerificationError(error);
  }

  return payload;
}

async function resolveAccessUser(
  payload: JWTPayload,
): Promise<EnsuredUserContext> {
  const userId = typeof payload.sub === "string" ? payload.sub : null;
  const userEmail = typeof payload.email === "string" ? payload.email : null;

  if (!userId || !userEmail) {
    throw new AppError("UNAUTHENTICATED");
  }

  return resolveSharedWorkspaceContext(userId, userEmail);
}

export async function resolveCloudflareAccessContext(
  headers: Headers,
): Promise<EnsuredUserContext> {
  return resolveAccessUser(await verifyAccessRequest(headers));
}

export async function resolveCloudflareAccessMcpContext(
  headers: Headers,
): Promise<EnsuredUserContext> {
  const payload = await verifyAccessRequest(headers);
  if (isServiceToken(payload)) {
    return resolveSharedWorkspaceOwnerContext();
  }
  return resolveAccessUser(payload);
}

function isServiceToken(payload: JWTPayload) {
  return (
    !payload.sub &&
    typeof payload.common_name === "string" &&
    payload.common_name.length > 0
  );
}
