const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/funding/library');
  await page.getByText('Dodaj projekt operatora').click();
  await page.getByLabel('Operator finansujący').selectOption('139');
  await page.getByRole('textbox', { name: 'Nazwa projektu operatora' }).click();
  await page.getByRole('textbox', { name: 'Nazwa projektu operatora' }).fill('test-project');
  await page.getByRole('button', { name: 'Dodaj projekt' }).click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();