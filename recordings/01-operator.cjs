const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding/operators/new');
  await page.getByRole('textbox', { name: 'Nazwa operatora' }).click();
  await page.getByRole('textbox', { name: 'Nazwa operatora' }).fill('test');
  await page.getByRole('textbox', { name: 'Strona WWW' }).click();
  await page.getByRole('textbox', { name: 'Strona WWW' }).fill('test.com');
  await page.getByRole('textbox', { name: 'Email' }).click();
  await page.getByRole('textbox', { name: 'Email' }).fill('test@test.com');
  await page.getByRole('textbox', { name: 'Email' }).press('Tab');
  await page.getByRole('textbox', { name: 'Telefon' }).fill('111111111');
  await page.getByRole('textbox', { name: 'Osoba kontaktowa' }).click();
  await page.getByRole('textbox', { name: 'Osoba kontaktowa' }).fill('');
  await page.getByRole('button', { name: 'Zapisz operatora' }).click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();