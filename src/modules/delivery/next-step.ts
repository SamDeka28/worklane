import type { BillingMode } from "@/modules/delivery/types";

export type ProjectNextStep = {
  title: string;
  detail: string;
  tab: "work" | "milestones" | "money";
  cta: string;
};

export function projectNextStep(input: {
  billingMode: BillingMode;
  logCount: number;
  openTasks: number;
  unbilledMilestones: number;
  milestonesNeedingAmount?: number;
  outstandingMinor: bigint;
  milestoneCount?: number;
  retainerBasis?: "fixed" | "hourly" | null;
  /** Monthly retainers: false until this calendar month has a charge. */
  chargedThisMonth?: boolean;
}): ProjectNextStep {
  const milestoneCount = input.milestoneCount ?? 0;

  if (
    (input.billingMode === "milestones" || input.billingMode === "single_charge") &&
    milestoneCount === 0
  ) {
    return {
      title: "Add the first milestone",
      detail: "Name a slice of work: amount optional until you’re ready to post a charge.",
      tab: "milestones",
      cta: "Add milestone",
    };
  }

  if (input.billingMode === "hourly" && input.logCount === 0) {
    return {
      title: "Log the first day of work",
      detail: "Hourly projects post a charge when you log hours or a fixed amount.",
      tab: "work",
      cta: "Log work",
    };
  }
  if (input.billingMode === "monthly" && input.retainerBasis === "hourly" && input.logCount === 0) {
    return {
      title: "Log this month's hours",
      detail: "An hourly retainer bills the time you log. Post the month once the hours are in.",
      tab: "work",
      cta: "Log work",
    };
  }
  if (input.billingMode === "monthly" && input.chargedThisMonth === false) {
    return {
      title: "Post this month",
      detail:
        input.retainerBasis === "hourly"
          ? "Add up this month's hours into one charge. Tax and deductions come off before the split."
          : "Charge the monthly amount. Tax and deductions come off before the split.",
      tab: "money",
      cta: "Post this month",
    };
  }
  if ((input.milestonesNeedingAmount ?? 0) > 0) {
    const count = input.milestonesNeedingAmount ?? 0;
    return {
      title: "Set milestone amounts",
      detail: `${count} unbilled milestone${count === 1 ? " needs" : "s need"} a positive amount before it can be charged.`,
      tab: "money",
      cta: "Set amounts",
    };
  }
  if (input.unbilledMilestones > 0) {
    return {
      title: "Post a milestone charge",
      detail: `${input.unbilledMilestones} milestone${input.unbilledMilestones === 1 ? " is" : "s are"} unbilled. Choose one to post a client charge.`,
      tab: "money",
      cta: "Bill a milestone",
    };
  }
  if (input.outstandingMinor > BigInt(0)) {
    return {
      title: "Collect what’s owed",
      detail: "Record a receipt against open charges.",
      tab: "money",
      cta: "Collect",
    };
  }
  if (input.billingMode === "hourly") {
    return {
      title: "Log today’s work",
      detail: "Keep the daily sheet in Worklane.",
      tab: "work",
      cta: "Log work",
    };
  }
  if (input.openTasks > 0) {
    return {
      title: "Move open tasks",
      detail: `${input.openTasks} still in to do or doing.`,
      tab: "work",
      cta: "Open board",
    };
  }
  return {
    title: "Delivery is set",
    detail: "Add tasks on the board, or archive when this engagement is done.",
    tab: "work",
    cta: "Open board",
  };
}
