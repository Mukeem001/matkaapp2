import dotenv from "dotenv";
import { fileURLToPath } from "node:url";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });
import { fetchAndUpdateMarketResult } from "../../src/lib/scraper";

async function testUpdateSingleMarket() {
  console.log("🧪 Testing fetchAndUpdateMarketResult for market ID 86 (WORLI MUMBAI)\n");

  try {
    const result = await fetchAndUpdateMarketResult(86);
    console.log("\n✅ Update Result:", result);
  } catch (err) {
    console.error("\n❌ Error:", err instanceof Error ? err.message : String(err));
  }
}

testUpdateSingleMarket().catch(console.error);
