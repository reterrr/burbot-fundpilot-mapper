const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding?view=institutions');
  await page.getByRole('textbox', { name: 'Szukaj operatorów' }).click();
  await page.getByRole('textbox', { name: 'Szukaj operatorów' }).fill('test');
  await page.getByRole('cell', { name: 'test', exact: true }).click();
  await page.getByRole('link', { name: 'Edytuj operatora test', exact: true }).click();
  await page.getByRole('link', { name: 'Wróć do operatorów' }).click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();