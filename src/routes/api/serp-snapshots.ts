import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { getAuthMode } from "@/lib/auth-mode";
import { canWorkInProjects } from "@/lib/org-permissions";
import { resolveCloudflareAccessMcpContext } from "@/middleware/ensure-user/cloudflareAccess";
import { resolveUserContextFromHeaders } from "@/middleware/ensure-user/resolve";
import type { EnsuredUserContext } from "@/middleware/ensure-user/types";
import { ProjectService } from "@/server/features/projects/services/ProjectService";
import { SerpSnapshotService } from "@/server/features/serp-snapshots/services/SerpSnapshotService";
import { ingestSerpSnapshotsBodySchema } from "@/types/schemas/serpSnapshots";

// Script-friendly twin of the ingest_serp_snapshots MCP tool, so a collector
// can push captures with one HTTP call. Behind Cloudflare Access a caller
// authenticates as a user (cf-access-token from `cloudflared access token`)
// or with an Access service token (CF-Access-Client-Id/-Secret) that the
// Access application's policy admits.
async function resolveCaller(headers: Headers): Promise<EnsuredUserContext> {
  if (getAuthMode(env.AUTH_MODE) === "cloudflare_access") {
    return resolveCloudflareAccessMcpContext(headers);
  }
  return resolveUserContextFromHeaders(headers);
}

export async function handleSerpSnapshotIngest(
  request: Request,
): Promise<Response> {
  let caller: EnsuredUserContext;
  try {
    caller = await resolveCaller(request.headers);
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!canWorkInProjects(caller.role)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = ingestSerpSnapshotsBodySchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!body.success) {
    return Response.json(
      { error: "Invalid body", issues: body.error.issues },
      { status: 400 },
    );
  }

  // One 404 for unknown, foreign and unpicked projects, so ids can't be probed.
  const project = await ProjectService.getAccessibleProject(
    caller,
    body.data.projectId,
  );
  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 });
  }

  const result = await SerpSnapshotService.ingest(project, body.data.snapshots);
  return Response.json(result, { status: 201 });
}

export const Route = createFileRoute("/api/serp-snapshots")({
  server: {
    handlers: {
      POST: ({ request }) => handleSerpSnapshotIngest(request),
    },
  },
});
