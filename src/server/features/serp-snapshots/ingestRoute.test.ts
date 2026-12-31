import { readdirSync, readFileSync } from "node:fs";
import { sort } from "remeda";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { handleSerpSnapshotIngest } from "@/routes/api/serp-snapshots";

const mocks = vi.hoisted(() => ({
  env: {
    AUTH_MODE: "hosted",
    DATABASE_PROVIDER: "d1",
    TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    POLICY_AUD: "aud",
  },
  jwtVerify: vi.fn(),
  resolveHostedContext: vi.fn(),
}));
const { client } = await vi.hoisted(async () => {
  const { createClient } = await import("@libsql/client");
  return { client: createClient({ url: "file::memory:" }) };
});

vi.mock("cloudflare:workers", () => ({ env: mocks.env }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(),
  jwtVerify: mocks.jwtVerify,
}));
vi.mock("@/middleware/ensure-user/hosted", () => ({
  resolveHostedContext: mocks.resolveHostedContext,
}));
vi.mock("@/db/d1/client", async () => {
  const { drizzle } = await import("drizzle-orm/libsql");
  const schema = await import("@/db/d1/schema");
  return { d1Db: drizzle(client, { schema }) };
});
vi.mock("@/db/pg/client", () => ({ pgDb: null }));

beforeAll(async () => {
  const migrations = sort(
    readdirSync("drizzle/sqlite").filter((file) => file.endsWith(".sql")),
    (a, b) => a.localeCompare(b),
  );
  for (const file of migrations) {
    await client.executeMultiple(
      readFileSync(`drizzle/sqlite/${file}`, "utf8"),
    );
  }
  await client.executeMultiple(`
    INSERT INTO user (id, name, email) VALUES ('pat', 'Pat', 'pat@example.com');
    INSERT INTO organization (id, name, slug, created_at) VALUES
      ('org', 'Org', 'org', 0), ('shared-workspace', 'Shared', 'shared-workspace', 0);
    INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-pat', 'org', 'pat', 'member', 0);
    INSERT INTO projects (id, organization_id, name, domain) VALUES
      ('picked', 'org', 'Picked', 'picked.com'), ('unpicked', 'org', 'Unpicked', 'unpicked.com'), ('shared', 'shared-workspace', 'Shared', 'shared.com');
    INSERT INTO member_projects VALUES ('m-pat', 'picked');
  `);
});
afterAll(() => client.close());

beforeEach(async () => {
  mocks.env.AUTH_MODE = "hosted";
  signInAs("member");
  await client.execute("DELETE FROM serp_snapshots");
});

function signInAs(role: string) {
  mocks.resolveHostedContext.mockResolvedValue({
    userId: "pat",
    organizationId: "org",
    role,
  });
}

function ingest(projectId: string, languageCode?: string) {
  return handleSerpSnapshotIngest(
    new Request("https://open-seo.test/api/serp-snapshots", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": "token" },
      body: JSON.stringify({
        projectId,
        snapshots: [
          {
            keyword: "seo",
            languageCode,
            collectedAt: "2026-10-01T10:00:00Z",
            organic: [],
          },
        ],
      }),
    }),
  );
}

async function storedProjects() {
  const { rows } = await client.execute(
    "SELECT project_id FROM serp_snapshots",
  );
  return rows.map((row) => row.project_id);
}

it("refuses a viewer, even for a project picked for them", async () => {
  signInAs("viewer");
  expect((await ingest("picked")).status).toBe(403);
  expect(await storedProjects()).toEqual([]);
});

it("lets a member write only to the projects picked for them", async () => {
  expect((await ingest("unpicked")).status).toBe(404);
  expect((await ingest("picked")).status).toBe(201);
  expect(await storedProjects()).toEqual(["picked"]);
});

it.each([
  ["service token", { sub: "", common_name: "collector.access" }],
  ["signed-in user", { sub: "sam", email: "sam@example.com" }],
])("ingests for a Cloudflare Access %s", async (_caller, payload) => {
  mocks.env.AUTH_MODE = "cloudflare_access";
  mocks.jwtVerify.mockResolvedValue({ payload });
  expect((await ingest("shared")).status).toBe(201);
  expect(await storedProjects()).toEqual(["shared"]);
});

it("rejects an Access token that is neither a user nor a service token", async () => {
  mocks.env.AUTH_MODE = "cloudflare_access";
  mocks.jwtVerify.mockResolvedValue({ payload: { sub: "" } });
  expect((await ingest("shared")).status).toBe(401);
});

it("rejects a malformed language code before storing anything", async () => {
  expect((await ingest("picked", "en_US")).status).toBe(400);
  expect(await storedProjects()).toEqual([]);
  for (const languageCode of ["en", "zh-CN"]) {
    expect((await ingest("picked", languageCode)).status).toBe(201);
  }
});
