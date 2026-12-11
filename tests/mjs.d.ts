declare module "*/normalize.mjs" {
  export const STOPWORDS: Set<string>;
  export function normalizeArabic(input: string): string;
  export function indexText(input: string): string;
  export function queryTokens(question: string, max?: number): string[];
  export function tokenAlternatives(token: string): string[];
}
