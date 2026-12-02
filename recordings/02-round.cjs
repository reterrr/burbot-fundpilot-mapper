const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding/rounds/new');
  await page.getByLabel('Operator').selectOption('139');
  await page.getByRole('textbox', { name: 'Nazwa robocza naboru' }).click();
  await page.getByRole('textbox', { name: 'Nazwa robocza naboru' }).fill('test-recruitment');
  await page.getByRole('textbox', { name: 'Numer oficjalny (opcjonalnie)' }).click();
  await page.getByRole('textbox', { name: 'Numer oficjalny (opcjonalnie)' }).fill('test-numer');
  await page.getByRole('button', { name: 'Utwórz szkic i uzupełnij dane' }).click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();