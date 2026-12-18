import { execFileSync } from "node:child_process";
import { mkdtempSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MongoClient, ObjectId } from "mongodb";

const FIBER_IMAGE = "nervos/fiber:0.9.1";
const FIBER_PASSWORD = process.env.FIBER_SECRET_KEY_PASSWORD ?? "local-vouch-fiber-password";

interface Args {
  user: string;
  project: string;
  environment: string;
  serviceName: string;
}

const parseArgs = (): Args => {
  const args = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const user = get("--user");
  const project = get("--project") ?? process.env.RAILWAY_PROJECT_ID;
  const environment = get("--env") ?? "production";
  if (!user) throw new Error("Missing --user <telegramId or mongo _id>");
  if (!project) throw new Error("Missing --project <railway project id> or RAILWAY_PROJECT_ID");
  const safe = user.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "user";
  const serviceName = get("--name") ?? `vouch-fiber-${safe}`;
  return { user, project, environment, serviceName };
};

const run = (command: string, args: string[], cwd: string): string => {
  console.log("$", command, args.join(" "));
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
};

const main = async (): Promise<void> => {
  const { user, project, environment, serviceName } = parseArgs();
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGODB_URI is required");

  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db();
  const users = db.collection("users");

  const filter = /^[0-9a-f]{24}$/i.test(user)
    ? { _id: new ObjectId(user) }
    : { telegramId: user };
  const existing = await users.findOne(filter);
  if (!existing) throw new Error("User not found: " + user);

  const fiberDir = resolve(process.cwd(), "deploy", "fiber");
  const workDir = mkdtempSync(join(tmpdir(), "vouch-fiber-"));
  try {
    cpSync(fiberDir, workDir, { recursive: true });

    run("railway", ["link", "-p", project, "-e", environment], workDir);

    run("railway", [
      "add",
      "--image", FIBER_IMAGE,
      "--service", serviceName,
      "--variables", `FIBER_SECRET_KEY_PASSWORD=${FIBER_PASSWORD},FIBER_AUTO_ACCEPT_CHANNEL_CKB_FUNDING_AMOUNT=10000000000`,
      "--json"
    ], workDir);

    try {
      run("railway", ["volume", "add", "--service", serviceName, "--mount-path", "/fiber", "--json"], workDir);
    } catch (error) {
      console.warn("Volume creation skipped or failed:", error instanceof Error ? error.message : error);
    }

    const domainOutput = run("railway", ["domain", "--service", serviceName, "--port", "8227", "--json"], workDir);
    const domain = JSON.parse(domainOutput) as { domain: string };
    const rpcUrl = domain.domain.replace(/\/$/, "");

    try {
      run("railway", ["tcp-proxy", "create", "--port", "8228", "--service", serviceName, "--json"], workDir);
    } catch (error) {
      console.warn("TCP proxy creation skipped or failed:", error instanceof Error ? error.message : error);
    }

    // Wait for the node to come up and report a pubkey.
    let pubkey: string | null = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 5000));
      try {
        const response = await fetch(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
          signal: AbortSignal.timeout(10000)
        });
        const payload = await response.json() as { result?: { pubkey?: string } };
        if (payload.result?.pubkey) {
          pubkey = payload.result.pubkey;
          break;
        }
      } catch {
        // Node not ready yet.
      }
    }
    if (!pubkey) throw new Error("Node did not report a pubkey in time: " + rpcUrl);

    await users.updateOne(
      { _id: existing._id },
      { $set: { fiberNodeRpcUrl: rpcUrl, fiberPubkey: pubkey, updatedAt: new Date() } }
    );

    console.log("Provisioned node for user", existing._id.toHexString());
    console.log("RPC URL:", rpcUrl);
    console.log("Pubkey:", pubkey);
    console.log("Next step: open a Fiber channel from the platform (hub) node to this node so it can receive payouts.");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    await client.close();
  }
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});