import { supplied } from "./support.mjs";

const size = { MICRO: "mikro", SMALL: "male", MEDIUM: "srednie", LARGE: "duze" };
const category = { NON_PUBLIC_FINANCE_EMPLOYER: "employer_non_jsfp",
  PUBLIC_FINANCE_EMPLOYER: "employer_jsfp", ENTERPRISE: "enterprise", B2C: "individual", NGO: "ngo" };
const contribution = { CASH: "monetary", WAGES: "salary" };
const labels = {
  exact: "stawka dokładna", base: "stawka bazowa", standard: "stawka standardowa",
  min: "stawka minimalna", average: "stawka średnia", max: "warunkowa górna granica",
};
const rateKeys = { exact: "refund_percent", base: "refund_percent_base", standard: "refund_percent_standard",
  min: "refund_percent_min", average: "refund_percent_avg", max: "refund_percent_max" };
const readEnum = (map, value) => Object.hasOwn(map, value) ? map[value] : undefined;

export function decimal(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim())) {
    const number = Number(value.trim());
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function readPercentages(rates, retain) {
  const values = {};
  for (const [kind, field] of Object.entries(rateKeys)) {
    if (!supplied(rates[kind])) continue;
    const value = decimal(rates[kind]);
    if (value !== null && value >= 0 && value <= 100) values[kind] = value;
    else retain(field, "Źródło zawiera procent poza zakresem 0–100 lub wartość nieliczbową.");
  }
  return values;
}

const pct = (value) => String(value).replace(".", ",") + "%";

export function mapFundingVariant(p, { retain, reject, unmapped }, { fundingRatePolicy = "strict" } = {}) {
  const companySize = readEnum(size, p.companySize);
  const applicant = companySize ? "enterprise" : readEnum(category, p.applicantCategory ?? p.companySize);
  if (!applicant || p.applicantCategory && readEnum(category, p.applicantCategory) !== applicant) {
    reject("APPLICANT_CATEGORY_UNSUPPORTED", "company_size", "FundPilot nie ma potwierdzonej kategorii dla tej grupy.");
  }
  if (p.sourceFields.service_category_id && !p.serviceCategory?.label) {
    reject("SERVICE_CATEGORY_UNAVAILABLE", "service", "Nie ustalono tożsamości usługi w źródle.");
  }

  const rates = readPercentages(p.subsidyPercent, retain);
  const useMaximum = fundingRatePolicy === "maximum-conditional";
  const highestRecorded = Object.entries(rates).reduce((best, entry) =>
    !best || entry[1] > best[1] ? entry : best, null);
  // Prefer an explicit declared maximum; otherwise use the highest recorded
  // percentage. Never invent a rate absent from the source.
  const selected = useMaximum
    ? rates.max !== undefined ? "max" : highestRecorded?.[0]
    : Object.keys(rates)[0];
  const rate = rates[selected];
  const conditional = Object.entries(p.sourceFields).filter(([field, value]) => supplied(value) &&
    /(?:condition|eligibility|rules)/iu.test(field));
  const conditionalNotes = p.notes?.includes("%") &&
    /(?:pod warunkiem|warunkow|jeżeli|jeśli|tylko dla|w zależności|do\s+\d|conditional|if eligible|only for|up to)/iu.test(p.notes);
  const distinct = new Set(Object.values(rates));
  const invalidDefinition = Object.keys(rates).length !== Object.values(p.subsidyPercent).filter(supplied).length;
  const fixed = distinct.size === 1 && (rates.exact !== undefined ||
    rates.min !== undefined && rates.max === rates.min) && !conditional.length && !conditionalNotes && !invalidDefinition;
  // A declared maximum must not contradict any other source rate.
  const inconsistentRange = rates.max !== undefined && Object.entries(rates)
    .some(([kind, value]) => kind !== "max" && value > rates.max);
  const confirmedMaximum = useMaximum && selected !== undefined && !invalidDefinition && !inconsistentRange;
  if (!fixed && !confirmedMaximum) {
    reject("FUNDING_RATE_UNREPRESENTABLE", "refund_percent",
      selected ? "Pole liczbowe FundPilot może wpływać na obliczenia. Wybór wymaga potwierdzenia jednej obowiązującej stawki." :
        "Źródło nie zawiera prawidłowej stawki dla obowiązkowego pola FundPilot.");
  }
  if (inconsistentRange) {
    reject("INVALID_SUBSIDY_RANGE", "refund_percent_max",
      "Deklarowana stawka maksymalna jest niższa od innej stawki podanej w źródle.");
  }

  const notes = [];
  if (confirmedMaximum && !fixed) {
    const sourceMeaning = rates.max !== undefined ? "maksymalna stawka dofinansowania" :
      "najwyższa stawka dofinansowania zapisana w Burbot";
    notes.push(`UWAGA: ${pct(rate)} w FundPilot to ${sourceMeaning} („do ${pct(rate)}”), a nie gwarantowana stawka dla każdego przedsiębiorcy. Uprawnienie do tej stawki zależy od warunków programu.`);
    const alternatives = Object.entries(rates).filter(([kind]) => kind !== selected);
    if (alternatives.length) notes.push("Pozostałe stawki ze źródła: " +
      alternatives.map(([kind, value]) => `${pct(value)} (${labels[kind]})`).join(", ") + ".");
    retain(rateKeys[selected], "Warunkową stawkę maksymalną zapisano jako liczbę zgodnie z wybraną polityką; pozostałe stawki i warunki zachowano w notatce i raporcie.");
  } else if (selected && !fixed) {
    notes.push(`Propozycja do weryfikacji z Burbota to ${pct(rate)} (${labels[selected]}).`);
    const alternatives = Object.entries(rates).filter(([kind]) => kind !== selected);
    if (alternatives.length) notes.push("Pozostałe stawki to " +
      alternatives.map(([kind, value]) => `${pct(value)} (${labels[kind]})`).join(", ") + ".");
    if (rates.max !== undefined) notes.push(`Po spełnieniu odpowiednich warunków dofinansowanie może wynieść do ${pct(rates.max)}.`);
    notes.push("Wartość liczbowa stanowi propozycję do oceny zasad programu. Potwierdź warunki przed użyciem jej do obliczeń.");
    retain(rateKeys[selected], "Znaczenie stawki zachowano w propozycji notatki. FundPilot udostępnia jedno pole liczbowe.");
  }
  if (conditional.length) {
    notes.push("Warunki ze źródła. " + conditional.map(([field, value]) =>
      field + " = " + (typeof value === "string" ? value : JSON.stringify(value))).join(". "));
  }
  const form = readEnum(contribution, p.ownContribution.form);
  if (supplied(p.ownContribution.form) && !form && p.ownContribution.form !== "UNSPECIFIED") {
    retain("own_contribution_form", "Oryginalną formę wkładu własnego zachowano w notatce.");
    notes.push(`Forma wkładu własnego wg Burbota to ${p.ownContribution.form}.`);
  }
  for (const [field, raw] of [["own_contribution_percent_min", p.ownContribution.minPercent],
    ["own_contribution_percent_standard", p.ownContribution.standardPercent]]) {
    if (!supplied(raw)) continue;
    const percent = decimal(raw);
    retain(field, "Osobny procent wkładu własnego zachowano w notatce i raporcie.");
    notes.push(`${field.endsWith("_min") ? "Minimalny" : "Standardowy"} wkład własny wg Burbota to ${percent == null ? raw : pct(percent)}.`);
  }
  const otherCaps = [
    ["max_service_value_pln", p.capsPln.serviceValue, "Maksymalna wartość usług"],
    ["max_refund_standard_pln", p.capsPln.standardRefund, "Standardowa maksymalna kwota refundacji"],
    ["max_refund_max_pln", p.capsPln.maxRefund, "Maksymalna kwota refundacji"],
  ];
  for (const [field, raw, label] of otherCaps) {
    if (!supplied(raw)) continue;
    const amount = decimal(raw);
    if (amount !== null && amount >= 0) notes.push(`${label} wg Burbota to ${String(amount).replace(".", ",")} PLN.`);
    retain(field, "Szczegółowy limit zachowano w raporcie i w notatce, jeśli kwota jest prawidłowa.");
  }
  if (p.notes) notes.push(p.notes);

  function cap(field, input) {
    if (!supplied(input)) return undefined;
    const amount = decimal(input);
    if (amount !== null && amount >= 0) return amount;
    retain(field, "Wartość limitu zachowano w raporcie do weryfikacji.");
    return undefined;
  }
  unmapped(p.sourceFields, ["id", "objectId", "importKey", "variant_no", "company_size", "service_category_id",
    "applicant_category", ...Object.values(rateKeys), "own_contribution_form", "own_contribution_percent_min",
    "own_contribution_percent_standard", "max_amount_pln", "max_per_person_pln", ...otherCaps.map(([field]) => field), "notes"]);
  return {
    fields: { applicant, companySize, service: p.serviceCategory?.label, rate, contribution: form,
      companyCap: cap("max_amount_pln", p.capsPln.perCompany), personCap: cap("max_per_person_pln", p.capsPln.perPerson),
      notes: notes.length ? notes.join(" ").replace(/\s+/gu, " ").trim() : undefined },
    conversion: { rule: fixed ? "FIXED_RATE" : confirmedMaximum ? "MAXIMUM_CONDITIONAL_RATE" :
      selected ? "REPRESENTATIVE_RATE_PROPOSAL" : "MISSING_RATE",
      selectionPolicy: fundingRatePolicy,
      selected: selected ? { sourceField: rateKeys[selected], value: rate, meaning: labels[selected] } : null,
      alternatives: rates, universallyApplicable: fixed },
  };
}
