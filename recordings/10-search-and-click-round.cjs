const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding/rounds');
  await page.locator('div').filter({ hasText: 'Strona nie znalezionaStrona,' }).nth(1).click();
  await page.getByRole('link', { name: 'Zarządzanie naborami' }).click();
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).click();
  await page.getByRole('searchbox', { name: 'Szukaj naboru' }).fill('test');
  await page.getByRole('button', { name: 'Otwórz nabór test-recruitment' }).click();
  await page.getByRole('button', { name: 'Zmień warunki i źródła' }).first().click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();