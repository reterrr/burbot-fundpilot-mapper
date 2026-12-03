import { normalized } from "./support.mjs";

// GUS NUTS 2024 and KTS documentation confirm one NUTS 2 region per
// voivodeship except Mazowieckie, which has two regions.
export const geographyReference = "https://stat.gov.pl/statystyka-regionalna/jednostki-terytorialne/system-kts/jednostki-kts-i-ich-symbole/";
const regions = {
  PL21: ["12", "małopolskie"], PL22: ["24", "śląskie"], PL41: ["30", "wielkopolskie"],
  PL42: ["32", "zachodniopomorskie"], PL43: ["08", "lubuskie"], PL51: ["02", "dolnośląskie"],
  PL52: ["16", "opolskie"], PL61: ["04", "kujawsko-pomorskie"], PL62: ["28", "warmińsko-mazurskie"],
  PL63: ["22", "pomorskie"], PL71: ["10", "łódzkie"], PL72: ["26", "świętokrzyskie"],
  PL81: ["06", "lubelskie"], PL82: ["18", "podkarpackie"], PL84: ["20", "podlaskie"],
};
const patterns = {
  WOJEWODZTWO: /^\d{2}$/u, POWIAT: /^\d{4}$/u, MIASTO_NA_PRAWACH_POWIATU: /^\d{4}$/u, GMINA: /^\d{6}[123]$/u,
};

export function geographicName(value) {
  return normalized(value).replace(/^(?:miasto na prawach powiatu|powiat|województwo|gmina|region) /u, "");
}

export function geographicIdentity(row) {
  if (row.terytCode && row.name && Object.hasOwn(patterns, row.type) && patterns[row.type].test(row.terytCode)) {
    return { name: row.name, code: row.terytCode, rule: "TERYT_NAME_MATCH" };
  }
  const region = row.nutsCode?.toUpperCase();
  if (row.terytCode || !Object.hasOwn(regions, region)) return null;
  const [code, name] = regions[region];
  if (row.name && geographicName(row.name) !== name) return null;
  return { name, code, rule: "NUTS2_WHOLE_VOIVODESHIP", reference: geographyReference };
}
