import { config } from "../src/config.js";
import { Database } from "../src/database.js";

const database = await Database.connect(config.mongoUri);
try {
  process.stdout.write("MongoDB indexes are ready.\n");
} finally {
  await database.close();
}
