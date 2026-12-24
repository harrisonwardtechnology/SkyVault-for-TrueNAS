import { z } from "zod";
import type { Db } from "./db.ts";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Plan = z.object({
  startAt: time, transfers: z.number().int().min(1).max(32),
  workLimit: z.boolean(), workStart: time, workEnd: time, workMBps: z.number().int().min(1).max(5000), autoSpeed: z.boolean(), autoPercent: z.number().int().min(10).max(95),
  checkDay: z.number().int().min(0).max(6), diskStopPercent: z.number().int().min(80).max(98), replacedAlert: z.number().int().min(10).max(1_000_000), movedHoldGB: z.number().int().min(1).max(1_000_000), deepGB: z.number().int().min(1).max(100_000),
}).strict().refine((p) => p.workStart < p.workEnd, { path: ["workEnd"] });
export type Plan = z.infer<typeof Plan>;
export const DEFAULT_PLAN: Plan = { startAt: "19:30", transfers: 8, workLimit: true, workStart: "07:00", workEnd: "19:00", workMBps: 100, autoSpeed: true, autoPercent: 80, checkDay: 0, diskStopPercent: 95, replacedAlert: 500, movedHoldGB: 100, deepGB: 500 };
export const getPlan = (db: Db): Plan => ({ ...DEFAULT_PLAN, ...db.get<Partial<Plan>>("plan", {}) });

const email = z.email().max(200);
export const Notify = z.object({
  emailFrom: z.union([email, z.literal("")]), emailTo: z.array(email).max(10),
  twilioAccount: z.string().regex(/^(AC[0-9a-f]{32})?$/), twilioKeySid: z.string().regex(/^(SK[0-9a-f]{32})?$/),
  smsFrom: z.string().regex(/^(\+[1-9]\d{7,14})?$/), smsTo: z.array(z.string().regex(/^\+[1-9]\d{7,14}$/)).max(5),
  goodNews: z.boolean(),
  relayUrl: z.string().max(300).regex(/^(https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?)?$/), relayClient: z.string().trim().max(200),
}).strict();
export type Notify = z.infer<typeof Notify>;
export const DEFAULT_NOTIFY: Notify = { emailFrom: "", emailTo: [], twilioAccount: "", twilioKeySid: "", smsFrom: "", smsTo: [], goodNews: false, relayUrl: "", relayClient: "" };
export const getNotify = (db: Db): Notify => ({ ...DEFAULT_NOTIFY, ...db.get<Partial<Notify>>("notify", {}) });

export const Access = z.object({
  teamDomain: z.string().regex(/^([a-z0-9-]+\.cloudflareaccess\.com)?$/), aud: z.string().regex(/^([0-9a-f]{64})?$/), admins: z.array(email.toLowerCase()).max(20),
}).strict();
export type Access = z.infer<typeof Access>;
export const getAccess = (db: Db): Access => db.get<Access>("access", { teamDomain: "", aud: "", admins: [] });

export const Report = z.object({ on: z.boolean(), day: z.number().int().min(0).max(6), at: time }).strict();
export type Report = z.infer<typeof Report>;
export const getReport = (db: Db): Report => ({ on: true, day: 1, at: "08:00", ...db.get<Partial<Report>>("report", {}) });

export const Drill = z.object({ on: z.boolean(), day: z.number().int().min(1).max(28) }).strict();
export type Drill = z.infer<typeof Drill>;
export const getDrill = (db: Db): Drill => ({ on: true, day: 1, ...db.get<Partial<Drill>>("drill", {}) });

// rclone's own timetable. Slow during work hours Monday to Friday, full speed nights and weekends.
// With auto speed on, "line" is what the last speed test measured, in bytes per second.
export function bwlimit(p: Plan, line = 0): string {
  if (!p.workLimit) return "";
  const slow = p.autoSpeed && line ? `${Math.max(5000, Math.round((line * p.autoPercent) / 100 / 1024))}K` : `${p.workMBps}M`;
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].flatMap((d) => [`${d}-${p.workStart},${slow}`, `${d}-${p.workEnd},off`]).join(" ");
}
// The next time the clock (in the container's time zone) reads HH:MM.
export function nextAt(hhmm: string, after: number): number {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(after);
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= after) d.setDate(d.getDate() + 1);
  return d.getTime();
}
// The next time it's that weekday at HH:MM.
export function nextOn(day: number, hhmm: string, after: number): number {
  let t = nextAt(hhmm, after);
  while (new Date(t).getDay() !== day) t = nextAt(hhmm, t);
  return t;
}
// The next time it's that day of the month at HH:MM. Days stop at 28, so every month has one.
export function nextMonthly(day: number, hhmm: string, after: number): number {
  let t = nextAt(hhmm, after);
  while (new Date(t).getDate() !== day) t = nextAt(hhmm, t);
  return t;
}
export function workTime(p: Plan, t: number): boolean {
  const d = new Date(t), day = d.getDay(), hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return p.workLimit && day >= 1 && day <= 5 && hm >= p.workStart && hm < p.workEnd;
}
