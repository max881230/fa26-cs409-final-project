import { createPool, migrate, Settings, withTransaction } from "./db.js";
import { loadDemoListings } from "./demo.js";
import { refreshListings } from "./discovery.js";

const VALID_COMMANDS = ["migrate", "seed-demo", "refresh-listings"];

async function main() {
  const command = process.argv[2];
  if (!VALID_COMMANDS.includes(command)) {
    console.error(
      `Usage: node server/cli.js <${VALID_COMMANDS.join("|")}>`
    );
    process.exit(1);
  }

  const settings = Settings.fromEnv();

  if (command === "migrate") {
    await migrate(settings);
    console.log("Database migrations applied.");
  } else if (command === "seed-demo") {
    const pool = createPool(settings);
    try {
      await withTransaction(pool, (db) => loadDemoListings(db));
    } finally {
      await pool.end();
    }
    console.log(
      "Synthetic demo listings loaded. Open the demo to seed its tracker."
    );
  } else {
    const count = await refreshListings(settings, { force: true });
    if (count === null) {
      console.log("Listing refresh already in progress.");
    } else {
      console.log(`Refreshed ${count} software listings from SimplifyJobs.`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});