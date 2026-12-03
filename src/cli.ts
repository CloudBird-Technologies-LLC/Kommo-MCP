/**
 * Server console commands (for the container's terminal in Easypanel, Coolify, docker exec…):
 *
 *   node dist/cli.js keys create <label>   creates an access key and prints it once
 *   node dist/cli.js keys list             lists the keys (never the keys themselves)
 *   node dist/cli.js keys revoke <id>      revokes a key
 *
 * Uses the same ACCESS_KEYS_FILE as the server; the running server picks the change up within seconds.
 */
import { AccessKeyStore } from "./auth/accessKeys.js";
import { loadConfig } from "./config.js";
import { setLogLevel } from "./logger.js";

const USAGE = `Usage:
  node dist/cli.js keys create <label>   create an access key (printed once)
  node dist/cli.js keys list             list the access keys
  node dist/cli.js keys revoke <id>      revoke an access key`;

function main(argv: string[]): number {
  const [group, cmd, ...rest] = argv;
  if (group !== "keys" || !cmd) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  setLogLevel("warn");
  const store = new AccessKeyStore(config.ACCESS_KEYS_FILE, config.ACCESS_KEYS);

  switch (cmd) {
    case "create": {
      const label = rest.join(" ").trim();
      if (!label) {
        console.error("Give the key a name: node dist/cli.js keys create <label>");
        return 2;
      }
      const { key, record } = store.create(label);
      console.log(`Access key created for "${record.label}" (id ${record.id}).`);
      console.log("");
      console.log(`  ${key}`);
      console.log("");
      console.log("Copy it now: only its hash is stored and it will not be shown again.");
      console.log("Agents send it as the x-api-key header. From now on every request with Kommo credentials needs a key.");
      return 0;
    }
    case "list": {
      const keys = store.list();
      if (!keys.length) {
        console.log("No access keys: any valid Kommo token can use this server. Create one with: node dist/cli.js keys create <label>");
        return 0;
      }
      console.log(`File: ${config.ACCESS_KEYS_FILE}`);
      for (const k of keys) {
        const created = k.created_at ? k.created_at.slice(0, 16).replace("T", " ") + " UTC" : "environment";
        console.log(`  ${k.id.padEnd(10)}  ${k.hint.padEnd(12)}  ${created.padEnd(20)}  ${k.label}`);
      }
      return 0;
    }
    case "revoke": {
      const id = rest[0];
      if (!id) {
        console.error("Give the key id (see: node dist/cli.js keys list)");
        return 2;
      }
      if (!store.revoke(id)) {
        console.error(`No revocable key with id "${id}". Keys from the ACCESS_KEYS variable are removed by editing that variable.`);
        return 1;
      }
      console.log(`Key ${id} revoked.${store.required ? "" : " No keys are left: the server is open to any valid Kommo token again."}`);
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
