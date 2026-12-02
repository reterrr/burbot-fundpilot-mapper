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
  await page.getByLabel('Projekt operatora').selectOption('26');
  await page.goto('https://fundpilot.pl/dashboard/funding/library?programId=26');
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();