/**
 * Deletes ALL data that came from the product store (AliExpress) — product
 * IDs, titles, prices, images and tracking links — from every reward. The
 * rewards themselves stay, with the parent's own name and description.
 *
 * Run only when AliExpress asks for its data to be deleted, or when the
 * affiliate cooperation ends (API agreement 13.2.2(c)). Not reversible.
 *
 * Run (from server/): npx ts-node scripts/purgeStoreData.ts --confirm
 */
import { AppDataSource } from '../src/data-source';
import { purgeStoreData } from '../src/services/storeProducts';

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm')) {
    console.log('This permanently deletes all product-store data from every reward. Re-run with --confirm.');
    return;
  }
  await AppDataSource.initialize();
  const affected = await purgeStoreData();
  console.log(`Purged product-store data from ${affected} reward(s).`);
  await AppDataSource.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
