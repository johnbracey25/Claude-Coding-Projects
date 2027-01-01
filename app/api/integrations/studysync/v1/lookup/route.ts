import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { sanitizeAvailability } from "@/lib/availability";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
const unavailable = () => reply({ error: "Unavailable" }, 404);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function POST(request: Request) {
  const key = process.env.STUDYSYNC_IMPORT_TOKEN;
  const allowed = process.env.STUDYSYNC_STUDY_IDS?.split(",").map(s => s.trim().toLowerCase());
  if (!key || key.length < 32 || !allowed?.some(id => uuid.test(id))) return unavailable();
  const expected = Buffer.from("Bearer " + key);
  const supplied = Buffer.from(request.headers.get("authorization") || "");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return unavailable();
  if (Number(request.headers.get("content-length")) > 1024) return unavailable();
  try {
    const input = await request.json();
    const db = createAdminClient();
    let { studyId, personId } = input;
    if (!studyId && typeof input.studyName === "string" && input.studyName.trim()) {
      const matches = await db.from("studies").select("id,name")
        .in("id", allowed.filter(id => uuid.test(id))).eq("status", "recruiting");
      const exact = matches.data?.filter(row => row.name.trim().toLowerCase() === input.studyName.trim().toLowerCase());
      if (matches.error || exact?.length !== 1) return unavailable();
      studyId = exact[0].id;
    }
    if (typeof studyId !== "string" || !uuid.test(studyId) || !allowed.includes(studyId.toLowerCase())) return unavailable();
    if (!personId && typeof input.email === "string") {
      const email = input.email.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.includes("*") || email.length > 254) return unavailable();
      const match = await db.from("people").select("id,email")
        .ilike("email", email.replace(/[\\%_]/g, "\\$&")).maybeSingle();
      if (match.error || !match.data || match.data.email?.toLowerCase() !== email) return unavailable();
      personId = match.data.id;
    }
    if (typeof personId !== "string" || !uuid.test(personId)) return unavailable();
    const candidate = await db.from("candidates").select("id,availability_pref")
      .eq("person_id", personId).eq("study_id", studyId)
      .eq("status", "responded").eq("response", "interested").maybeSingle();
    if (candidate.error || !candidate.data) return unavailable();
    const [person, study, booked] = await Promise.all([
      db.from("people").select("first_name,last_name,email,phone")
        .eq("id", personId).eq("status", "active").eq("consent_to_contact", true)
        .is("archived_at", null).maybeSingle(),
      db.from("studies").select("name,visit_plan,start_window,end_window,min_lead_hours,buffer_min")
        .eq("id", studyId).eq("status", "recruiting").maybeSingle(),
      db.from("appointments").select("id").eq("study_id", studyId)
        .eq("person_id", personId).neq("status", "cancelled").limit(1),
    ]);
    if (person.error || study.error || booked.error || !person.data || !study.data || !booked.data) return unavailable();
    if (booked.data.length) return reply({ error: "Existing appointment" }, 409);
    const p = person.data;
    const scheduling = process.env.STUDYSYNC_SCHEDULING_IDS?.split(",").map(s => s.trim().toLowerCase());
    return reply({
      candidate: candidate.data.id, personId, studyId,
      contact: { name: [p.first_name, p.last_name].filter(Boolean).join(" "), email: p.email || "", phone: p.phone || "" },
      preferences: sanitizeAvailability(candidate.data.availability_pref),
      study: study.data,
      scheduling: scheduling?.includes(studyId.toLowerCase()) === true,
    });
  } catch {
    return reply({ error: "Lookup failed" }, 503);
  }
}

// A deployment check for staff. Never query records or reveal secret configuration.
export function GET() {
  return reply({ service: "StudySync lookup", version: 1 });
}
