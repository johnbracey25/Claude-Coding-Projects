"use server";

import { createClient } from "@/lib/supabase/server";
import { sanitizeAvailability } from "@/lib/availability";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const failed = (message: string) => ({ ok: false, message });

// Only identifiers come from the browser. Re-read consent and status with staff RLS.
export async function passToCalSync(studyId: string, candidateId: string, visit: number) {
  if (!uuid.test(studyId) || !uuid.test(candidateId) || !Number.isInteger(visit) || visit < 0 || visit >= 50)
    return failed("Check the study and visit.");
  try {
    const db = createClient();
    const { data: { user }, error } = await db.auth.getUser();
    if (error || !user?.email || !user.email_confirmed_at || user.is_anonymous)
      return failed("Sign in again.");
    const { data: aal, error: mfaError } = await db.auth.mfa.getAuthenticatorAssuranceLevel();
    if (mfaError || !aal || (aal.nextLevel === "aal2" && aal.currentLevel !== "aal2"))
      return failed("Complete sign-in verification.");
    const key = process.env.CALSYNC_TRANSFER_TOKEN;
    const url = process.env.CALSYNC_TRANSFER_URL;
    if (!key || key.length < 32 || !url || !/^https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/eve-transfer$/.test(url))
      return failed("CalSync transfer is not configured.");
    if (!process.env.STUDYSYNC_STUDY_IDS?.split(",").some(id => id.trim().toLowerCase() === studyId.toLowerCase()))
      return failed("This study is not enabled for transfer.");
    const candidate = await db.from("candidates").select("id,person_id,availability_pref")
      .eq("id", candidateId).eq("study_id", studyId).eq("status", "responded")
      .eq("response", "interested").maybeSingle();
    if (candidate.error || !candidate.data) return failed("An interested response is required.");
    const personId = candidate.data.person_id;
    const [person, study, booked] = await Promise.all([
      db.from("people").select("first_name,last_name,email,phone")
        .eq("id", personId).eq("status", "active").eq("consent_to_contact", true)
        .is("archived_at", null).maybeSingle(),
      db.from("studies").select("visit_plan,name").eq("id", studyId).eq("status", "recruiting").maybeSingle(),
      db.from("appointments").select("id").eq("study_id", studyId)
        .eq("person_id", personId).neq("status", "cancelled").limit(1),
    ]);
    if (person.error || study.error || booked.error || !person.data || !study.data?.visit_plan?.visits?.[visit] || !booked.data)
      return failed("Check active status, consent and recruiting study.");
    if (booked.data.length) return failed("Already scheduled in EVE. Review there.");
    const allowed = process.env.STUDYSYNC_STUDY_IDS.split(",").map(id => id.trim()).filter(id => uuid.test(id));
    const studyName = study.data.name.trim().toLowerCase();
    const approved = await db.from("studies").select("name").in("id", allowed).eq("status", "recruiting");
    if (approved.error || approved.data?.filter(row => row.name.trim().toLowerCase() === studyName).length !== 1)
      return failed("Check the study name. It must uniquely identify one approved study.");
    const p = person.data;
    const response = await fetch(url, {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        sender: user.email.toLowerCase(), studyName: study.data.name, studyId, personId, candidate: candidate.data.id, visit,
        contact: { name: [p.first_name, p.last_name].filter(Boolean).join(" "), email: p.email || "", phone: p.phone || "" },
        preferences: sanitizeAvailability(candidate.data.availability_pref),
      }),
    });
    const result = await response.json().catch(() => null);
    if (response.ok && result?.status === "created") return { ok: true, message: "Saved as draft" };
    if (response.ok && result?.status === "existing") return { ok: true, message: "Already in CalSync" };
    if (response.status === 403) return failed("Check CalSync intake access.");
    if (response.status === 401) return failed("Check the transfer token.");
    if (response.status === 422) return failed("Check the study mapping and visit in CalSync.");
    if (response.status === 409) return failed("Possible match or concurrent edit. Check Participants.");
    return failed("Transfer unavailable. Check setup and retry.");
  } catch {
    return failed("Transfer could not be confirmed. Retry safely.");
  }
}
