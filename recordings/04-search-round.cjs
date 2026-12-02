const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding');
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).click();
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).fill('test-recruitment');
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).press('Enter');
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).click();
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).press('Enter');
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();