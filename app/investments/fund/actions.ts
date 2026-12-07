"use server";

import { supabaseServer } from "@/lib/supabaseServer";
import { withdrawableOn, type FundHolding, type FundWithdrawal } from "@/lib/fundEngine";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

const today = () => new Date().toISOString().slice(0, 10);
// Every redirect carries the holding (?h=) so the page stays on the fund that was acted on.
const url = (h: string, q = "", anchor = "") => `/investments/fund?h=${encodeURIComponent(h)}${q ? "&" + q : ""}${anchor}`;
const back = (h: string, msg: string, anchor = ""): never => redirect(url(h, `fund_error=${encodeURIComponent(msg)}`, anchor));

async function loadHolding(sb: ReturnType<typeof supabaseServer>, id: string) {
  const { data } = await sb.from("fund_holdings").select("*").eq("id", id).maybeSingle();
  return data as { id: string; start_date: string; start_value: number; start_units: number; units_confirmed?: boolean } | null;
}

export async function addFundRate(formData: FormData) {
  const holdingId = String(formData.get("holding_id") || "");
  const date = String(formData.get("effective_date") || "");
  const pct = Number(String(formData.get("annual_rate") ?? "").trim());
  const sb = supabaseServer();
  const h = await loadHolding(sb, holdingId);
  if (!h) back(holdingId, "Fund not found.", "#rates");
  if (!date || date <= h!.start_date) back(holdingId, `Effective date must be after the start date (${h!.start_date}).`, "#rates");
  if (isNaN(pct) || pct < 0 || pct > 100) back(holdingId, "Rate must be a percentage between 0 and 100.", "#rates");
  const { error } = await sb.from("fund_rates").upsert(
    { holding_id: holdingId, effective_date: date, annual_rate: pct / 100, note: "Advised rate" },
    { onConflict: "holding_id,effective_date" },
  );
  if (error) back(holdingId, "Could not save rate: " + error.message, "#rates");
  revalidatePath("/investments/fund");
  redirect(url(holdingId, "fund_ok=rate", "#rates"));
}

// Edit the base rate (the rate dated on the holding's start date). Re-prices the
// whole holding from its start; the row's note records the edit date and prior rate.
export async function editBaseRate(formData: FormData) {
  const holdingId = String(formData.get("holding_id") || "");
  const pct = Number(String(formData.get("annual_rate") ?? "").trim());
  const sb = supabaseServer();
  const h = await loadHolding(sb, holdingId);
  if (!h) back(holdingId, "Fund not found.", "#rates");
  if (isNaN(pct) || pct < 0 || pct > 100) back(holdingId, "Rate must be a percentage between 0 and 100.", "#rates");
  const { data: base } = await sb.from("fund_rates").select("id, annual_rate, note")
    .eq("holding_id", holdingId).lte("effective_date", h!.start_date)
    .order("effective_date", { ascending: true }).limit(1).maybeSingle();
  if (!base) back(holdingId, "Base rate not found for this fund.", "#rates");
  const was = (Number((base as any).annual_rate) * 100).toFixed(2);
  const oldNote = String((base as any).note || "");
  const stem = oldNote.startsWith("Placeholder") ? "Advised base rate" : oldNote.replace(/ · edited .*$/, "") || "Base rate";
  const note = `${stem} · edited ${today()} (was ${was}%)`;
  const { error } = await sb.from("fund_rates").update({ annual_rate: pct / 100, note }).eq("id", (base as any).id);
  if (error) back(holdingId, "Could not save rate: " + error.message, "#rates");
  revalidatePath("/investments/fund");
  redirect(url(holdingId, "fund_ok=base", "#rates"));
}

export async function removeFundRate(formData: FormData) {
  const id = String(formData.get("rate_id") || "");
  const sb = supabaseServer();
  const { data: r } = await sb.from("fund_rates").select("id, effective_date, holding_id").eq("id", id).maybeSingle();
  const holdingId = String((r as any)?.holding_id || formData.get("holding_id") || "");
  if (!r) back(holdingId, "Rate not found.", "#rates");
  const h = await loadHolding(sb, holdingId);
  if (h && (r as any).effective_date <= h.start_date) back(holdingId, "The base rate can't be removed; use Edit or add a new dated rate instead.", "#rates");
  await sb.from("fund_rates").delete().eq("id", id);
  revalidatePath("/investments/fund");
  redirect(url(holdingId, "", "#rates"));
}

export async function addFundWithdrawal(formData: FormData) {
  const holdingId = String(formData.get("holding_id") || "");
  const date = String(formData.get("withdrawal_date") || "");
  const all = formData.get("all_units") === "on";
  let units = Number(String(formData.get("units") ?? "").trim());
  const sb = supabaseServer();
  const h = await loadHolding(sb, holdingId);
  if (!h) back(holdingId, "Fund not found.", "#withdraw");
  if (h!.units_confirmed === false) back(holdingId, "Withdrawals are by units, and this fund's unit holding hasn't been confirmed yet.", "#withdraw");
  if (!date || date < h!.start_date || date > today()) back(holdingId, `Choose a date between ${h!.start_date} and today.`, "#withdraw");

  const { data: wdRows } = await sb.from("fund_withdrawals").select("withdrawal_date, units").eq("holding_id", holdingId);
  const holding: FundHolding = { startDate: h!.start_date, startValue: Number(h!.start_value), startUnits: Number(h!.start_units) };
  const wds: FundWithdrawal[] = (wdRows || []).map((w: any) => ({ date: w.withdrawal_date, units: Number(w.units) }));
  const available = withdrawableOn(holding, wds, date);
  if (all) units = available;
  if (isNaN(units) || units <= 0) back(holdingId, "Enter the number of units to withdraw.", "#withdraw");
  if (units > available + 0.00005) back(holdingId, `Only ${available.toLocaleString("en-US", { maximumFractionDigits: 4 })} units can be withdrawn on ${date}.`, "#withdraw");

  const { error } = await sb.from("fund_withdrawals").insert({
    holding_id: holdingId, withdrawal_date: date, units: Math.round(units * 10000) / 10000,
    note: all ? "Full liquidation" : null,
  });
  if (error) back(holdingId, "Could not save withdrawal: " + error.message, "#withdraw");
  revalidatePath("/investments/fund");
  redirect(url(holdingId, "fund_ok=withdrawal", "#withdraw"));
}

export async function removeFundWithdrawal(formData: FormData) {
  const id = String(formData.get("withdrawal_id") || "");
  const sb = supabaseServer();
  const { data: w } = await sb.from("fund_withdrawals").select("holding_id").eq("id", id).maybeSingle();
  const holdingId = String((w as any)?.holding_id || formData.get("holding_id") || "");
  await sb.from("fund_withdrawals").delete().eq("id", id);
  revalidatePath("/investments/fund");
  redirect(url(holdingId, "", "#withdraw"));
}
