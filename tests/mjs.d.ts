declare module "*/normalize.mjs" {
  export const STOPWORDS: Set<string>;
  export function normalizeArabic(input: string): string;
  export function indexText(input: string): string;
  export function queryTokens(question: string, max?: number): string[];
  export function lightStem(token: string): string;
  export function fold(stem: string): string;
  export function matchForms(token: string): { form: string; weight: number }[];
  export function indexForms(token: string): string[];
}
