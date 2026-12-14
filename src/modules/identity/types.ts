import type { IsoCurrency } from "@/shared/money";

export const ORG_ROLES = [
  "owner",
  "admin",
  "member",
  "viewer",
  "partner",
] as const;

export type OrgRole = (typeof ORG_ROLES)[number];

export const MODULE_KEYS = [
  "crm",
  "documents",
  "delivery",
  "finance",
  "partners",
  "portal",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export type OrgModules = Record<ModuleKey, boolean>;

export const DEFAULT_MODULES: OrgModules = {
  crm: true,
  documents: true,
  delivery: true,
  finance: true,
  partners: true,
  portal: false,
};

export type OrganizationFeatures = {
  multiCurrency: boolean;
};

export type Organization = {
  id: string;
  slug: string;
  name: string;
  defaultCurrency: IsoCurrency;
  features: OrganizationFeatures;
  timezone: string;
  modules: OrgModules;
};

export const RESERVED_ORG_SLUGS = new Set([
  "login",
  "signup",
  "auth",
  "api",
  "brand",
  "onboarding",
  "app",
  "portal",
  "invite",
  "docs",
  "t",
  "mcp",
  "oauth",
  "connect",
  "privacy",
  "terms",
  ".well-known",
]);

export const DEMO_ORGANIZATION: Organization = {
  id: "demo-org",
  slug: "studio",
  name: "Worklane Studio",
  defaultCurrency: "USD",
  features: { multiCurrency: true },
  timezone: "America/New_York",
  modules: DEFAULT_MODULES,
};
