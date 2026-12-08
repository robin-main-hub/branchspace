export interface GenUiMetricItem {
  label: string;
  value: string;
  delta?: string;
}

export interface GenUiBarItem {
  label: string;
  value: number;
  unit?: string;
}

export interface GenUiProgressItem {
  label: string;
  percent: number;
  note?: string;
}

export type GenUiCalloutTone = 'info' | 'accent' | 'warning';

export type GenUiComponent =
  | { type: 'metrics'; items: GenUiMetricItem[] }
  | { type: 'bar_chart'; title?: string; items: GenUiBarItem[] }
  | { type: 'table'; title?: string; columns: string[]; rows: string[][] }
  | { type: 'progress'; items: GenUiProgressItem[] }
  | { type: 'callout'; tone?: GenUiCalloutTone; title?: string; body: string };

export interface GenUiDocument {
  title?: string;
  subtitle?: string;
  components: GenUiComponent[];
  partial?: boolean;
}
