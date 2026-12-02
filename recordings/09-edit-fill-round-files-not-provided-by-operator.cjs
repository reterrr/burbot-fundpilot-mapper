const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: '.auth/fundpilot.json'
  });
  const page = await context.newPage();
  await page.goto('https://fundpilot.pl/dashboard/admin/funding/rounds/302/conditions');
  await page.getByRole('link', { name: 'Dokumenty' }).click();
  await page.getByRole('button', { name: 'Dodaj dokument' }).click();
  await page.locator('#doc-label-302-3').click();
  await page.locator('#doc-label-302-3').fill('teestowy bez wzoru');
  await page.locator('#doc-purpose-302-3').click();
  await page.locator('#doc-purpose-302-3').fill('testowy');
  await page.locator('#doc-requirement-302-3').selectOption('conditional');
  await page.locator('#doc-mode-302-3').selectOption('without_operator_template');
  await page.locator('#doc-signature-302-3').selectOption('not_required');
  await page.locator('#doc-signature-302-3').selectOption('external_operator');
  await page.getByRole('textbox', { name: 'Kiedy dokument jest wymagany' }).click();
  await page.getByRole('textbox', { name: 'Kiedy dokument jest wymagany' }).fill('testowy');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).click();
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).fill('tu musimy wymyslic etapy rekrutacji np. REKRUTACJA ROZLICZENIE etc');
  await page.getByLabel('Odpowiedzialność').selectOption('client');
  await page.getByLabel('Odpowiedzialność').selectOption('fundpilot');
  await page.getByLabel('Odpowiedzialność').selectOption('shared');
  await page.getByLabel('Odpowiedzialność').selectOption('client');
  await page.getByRole('textbox', { name: 'Oczekiwany dokument lub dowód' }).click();
  await page.getByRole('textbox', { name: 'Oczekiwany dokument lub dowód' }).fill('dokument testowy jakis');
  await page.locator('#doc-source-302-3').click();
  await page.locator('#doc-source-302-3').fill('https://test.com');
  await page.locator('#doc-source-file-302-3').selectOption('453');
  await page.locator('#doc-source-description-302-3').click();
  await page.locator('#doc-source-description-302-3').fill('https://test.com');
  await page.locator('#doc-source-description-302-3').press('Escape');
  await page.getByRole('button', { name: 'Zapisz szkic' }).click();
  await page.locator('#doc-source-description-302-3').click();
  await page.locator('#doc-source-description-302-3').fill('https://test.com wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww');
  await page.getByRole('button', { name: 'Zapisz szkic' }).click();
  await page.locator('#doc-source-description-302-3').click();
  await page.locator('#doc-source-description-302-3').fill('https://test.com');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).click();
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).fill('tu musimy wymyslic etapy rekrutacji  REKRUTACJA ROZLICZENIE etc');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).press('ControlOrMeta+ArrowRight');
  await page.getByRole('textbox', { name: 'Etap dostarczenia' }).fill('tu musimy wymyslic etapy rekrutacji  REKRUTACJA ROZLICZENIE');
  await page.getByRole('button', { name: 'Zapisz szkic' }).click();
  await page.getByRole('button', { name: 'Zakończ zbieranie materiałów' }).click();
  await page.close();

  // ---------------------
  await context.close();
  await browser.close();
})();