import { NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { BIZ } from "../../data";
import { normaliseAuPhone } from "../../../lib/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ---------------------------------------------------------------
// Lead endpoint — emails the lead, appends it to a Google Sheet, fires an
// SMS, and emails the patient a confirmation on submit.
//
// All channels are attempted independently: one failing never stops the
// others, and none failing ever fails the submission, because the patient
// should not see an error for a delivery problem at our end. Whatever
// happens, the full lead is logged so it can be recovered from the platform
// logs.
//
// Required env (set in Vercel, never committed — .env*.local is gitignored):
//   email:  SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, LEAD_EMAIL_TO
//           LEAD_EMAIL_FROM is optional and defaults to SMTP_USER.
//           LEAD_EMAIL_CC is optional and defaults to the Shopa team below.
//           LEAD_EMAIL_BCC is optional and defaults to the Shopa team below.
//   sheet:  SHEETS_WEBHOOK_URL  the Apps Script web app /exec URL
//           SHEETS_TOKEN        shared secret the script checks
//   sms:    SMS_PROVIDER  "ghl" | "clicksend" | "twilio"
//           LEAD_SMS_TO   comma-separated E.164, e.g. "+61412345678"
//           clicksend:    CLICKSEND_USERNAME, CLICKSEND_API_KEY
//           twilio:       TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM
//           ghl:          GHL_WEBHOOK_URL (recipient set in the workflow)
//
// Any channel can be left unconfigured; it is simply skipped.
// ---------------------------------------------------------------

type Lead = Record<string, unknown>;

// Best-effort throttle. Serverless instances don't share memory, so this
// blunts a burst against one instance rather than guaranteeing a global cap —
// it exists so a scripted flood can't run up an SMS bill unattended.
const HITS = new Map<string, number[]>();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;

function rateLimited(ip: string) {
  const now = Date.now();
  const recent = (HITS.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  HITS.set(ip, recent);
  if (HITS.size > 500) HITS.clear();
  return recent.length > MAX_PER_WINDOW;
}

function str(v: unknown, max = 120) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function buildMessage(lead: Lead) {
  const where = [str(lead.suburb), str(lead.postcode)]
    .filter(Boolean)
    .join(" ");
  return [
    `New veneers lead - ${BIZ.location}`,
    `Name: ${str(lead.name)}`,
    `Phone: ${str(lead.phone)}`,
    `Email: ${str(lead.email)}`,
    where ? `Suburb: ${where}` : "",
    str(lead.timeline) ? `Timeline: ${str(lead.timeline)}` : "",
    str(lead.funding) ? `Funding: ${str(lead.funding)}` : "",
    str(lead.employment) ? `Employment: ${str(lead.employment)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// Every field the form collects, in the order it is useful to read them.
const EMAIL_ROWS: [string, string][] = [
  ["Lead source", "lead_source"],
  ["Name", "name"],
  ["Phone", "phone"],
  ["Email", "email"],
  ["Suburb", "suburb"],
  ["Postcode", "postcode"],
  ["Timeline", "timeline"],
  ["Employment", "employment"],
  ["Funding", "funding"],
  ["Source", "utm_source"],
  ["Medium", "utm_medium"],
  ["Campaign", "utm_campaign"],
  ["Content", "utm_content"],
  ["Term", "utm_term"],
  ["Google click id", "gclid"],
  ["Meta click id", "fbclid"],
  ["Landing page", "landing_url"],
  ["Referrer", "referrer"],
  ["Submitted", "submitted_at"],
];

// One readable answer to "where did this lead come from", for every lead —
// UTM tags first, then ad click ids, then the referring site, else Direct.
function leadSource(lead: Lead) {
  const utm = str(lead.utm_source);
  if (utm) {
    const medium = str(lead.utm_medium);
    return medium ? `${utm} / ${medium}` : utm;
  }
  if (str(lead.gclid)) return "Google Ads";
  if (str(lead.fbclid)) return "Facebook / Instagram ad";

  let host = "";
  try {
    host = new URL(str(lead.referrer, 400)).hostname.replace(/^www\./, "");
  } catch {}
  let own = "";
  try {
    own = new URL(str(lead.landing_url, 400)).hostname.replace(/^www\./, "");
  } catch {}
  if (!host || host === own) return "Direct (no referrer)";
  if (/(^|\.)google\./.test(host)) return "Google search (organic)";
  if (/(^|\.)bing\.com$/.test(host)) return "Bing search (organic)";
  if (/(^|\.)(facebook\.com|fb\.com|instagram\.com)$/.test(host))
    return "Facebook / Instagram (organic)";
  return `Website: ${host}`;
}

function esc(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendEmail(lead: Lead) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const to = (process.env.LEAD_EMAIL_TO ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const cc = (
    process.env.LEAD_EMAIL_CC ??
    "chad@shopamarketing.com,neil@shopamarketing.com"
  )
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const bcc = (
    process.env.LEAD_EMAIL_BCC ||
    "nico@shopamarketing.com,pkelly@shopamarketing.com.au"
  )
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

  if (!host || !user || !pass || to.length === 0) return false;

  const port = Number(process.env.SMTP_PORT ?? 587);
  const transporter = nodemailer.createTransport({
    host,
    port,
    // 465 is implicit TLS; 587 upgrades via STARTTLS.
    secure: port === 465,
    auth: { user, pass },
  });

  const rows = EMAIL_ROWS.map(([label, key]) => [label, str(lead[key], 400)])
    .filter(([, v]) => v)
    .map(([label, v]) => [label, v] as [string, string]);

  const text = rows.map(([l, v]) => `${l}: ${v}`).join("\n");
  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;font-size:15px;color:#10323d">
<h2 style="margin:0 0 4px;font-size:19px">New veneers enquiry — ${esc(
    BIZ.location
  )}</h2>
<p style="margin:0 0 16px;color:#607680">${esc(BIZ.name)} · ${esc(
    BIZ.address
  )}</p>
<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
${rows
  .map(
    ([l, v]) =>
      `<tr><td style="padding:5px 18px 5px 0;color:#607680;vertical-align:top;white-space:nowrap">${esc(
        l
      )}</td><td style="padding:5px 0"><strong>${esc(v)}</strong></td></tr>`
  )
  .join("\n")}
</table>
<p style="margin:20px 0 0;color:#607680;font-size:13px">Sent automatically by the ${esc(
    BIZ.location
  )} veneers landing page.</p>
</div>`;

  await transporter.sendMail({
    from: process.env.LEAD_EMAIL_FROM || user,
    to,
    cc,
    bcc,
    // Reply goes to the patient, so the team can answer straight from the alert.
    replyTo: str(lead.email) || undefined,
    subject: `New Veneers Lead — ${BIZ.location} — ${
      str(lead.name) || "Website enquiry"
    }`,
    text,
    html,
  });
  return true;
}

// Appends the lead to the shared Google Sheet via an Apps Script web app.
// The script picks the tab from `location`, so all three sites post to the
// same URL and land in their own tab.
// Patient-facing confirmation. The name is only used when it looks like a
// name, so a bot can't turn this into a relay for its own text.
async function sendAcknowledgement(lead: Lead) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const patient = str(lead.email);
  if (!host || !user || !pass || !patient) return false;

  const port = Number(process.env.SMTP_PORT ?? 587);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const first = str(lead.name, 60).split(/\s+/)[0] ?? "";
  const greeting = /^[A-Za-zÀ-ÖØ-öø-ÿ'-]{1,30}$/.test(first) ? `Hi ${first},` : "Hi there,";
  const replyTo = (process.env.LEAD_EMAIL_TO ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

  const text = [
    greeting,
    "",
    `Thanks for your veneers enquiry with ${BIZ.name} ${BIZ.location}. We've received your details.`,
    "",
    `Our ${BIZ.location} team will call you to confirm a consultation time that suits you.`,
    "",
    `If you'd like to speak with us sooner, call ${BIZ.phone}.`,
    "",
    `${BIZ.name} ${BIZ.location}`,
    BIZ.address,
    BIZ.phone,
  ].join("\n");

  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.55;color:#10323d;max-width:560px">
<p style="margin:0 0 14px">${esc(greeting)}</p>
<p style="margin:0 0 14px">Thanks for your veneers enquiry with ${esc(BIZ.name)} ${esc(
    BIZ.location
  )}. We've received your details.</p>
<p style="margin:0 0 14px">Our ${esc(
    BIZ.location
  )} team will call you to confirm a consultation time that suits you.</p>
<p style="margin:0 0 22px">If you'd like to speak with us sooner, call <a href="${esc(
    BIZ.phoneHref
  )}" style="color:#10323d;font-weight:600">${esc(BIZ.phone)}</a>.</p>
<p style="margin:0;padding-top:14px;border-top:1px solid #dde6e9;color:#607680;font-size:13px">
<strong style="color:#10323d">${esc(BIZ.name)} ${esc(BIZ.location)}</strong><br>${esc(
    BIZ.address
  )}<br>${esc(BIZ.phone)}</p>
</div>`;

  await transporter.sendMail({
    from: {
      name: `${BIZ.name} ${BIZ.location}`,
      address: process.env.LEAD_EMAIL_FROM || user,
    },
    to: patient,
    replyTo: replyTo.length ? replyTo : undefined,
    subject: `We've received your veneers enquiry — ${BIZ.name} ${BIZ.location}`,
    text,
    html,
  });
  return true;
}

async function sendToSheet(lead: Lead) {
  const url = process.env.SHEETS_WEBHOOK_URL;
  if (!url) return false;

  const payload: Record<string, string> = {
    token: process.env.SHEETS_TOKEN ?? "",
    location: BIZ.location,
  };
  EMAIL_ROWS.forEach(([, key]) => {
    payload[key] = str(lead[key], 400);
  });

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    // Apps Script answers with a 302 to script.googleusercontent.com.
    redirect: "follow",
  });
  const body = await res.text();
  if (!res.ok || !body.includes('"ok":true')) {
    throw new Error(`Sheets ${res.status}: ${body.slice(0, 200)}`);
  }
  return true;
}

async function sendClickSend(to: string[], body: string) {
  const user = process.env.CLICKSEND_USERNAME;
  const key = process.env.CLICKSEND_API_KEY;
  if (!user || !key) throw new Error("ClickSend credentials missing");

  const res = await fetch("https://rest.clicksend.com/v3/sms/send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${user}:${key}`).toString("base64")}`,
    },
    body: JSON.stringify({
      messages: to.map((n) => ({ source: "web", to: n, body })),
    }),
  });
  if (!res.ok) {
    throw new Error(`ClickSend ${res.status}: ${await res.text()}`);
  }
}

// The recipient lives in the GHL workflow's Internal Notification action, so
// LEAD_SMS_TO does nothing here — changing it will not change who gets texted.
async function sendGhl(body: string, lead: Lead) {
  const url = process.env.GHL_WEBHOOK_URL;
  if (!url) throw new Error("GHL webhook URL missing");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: body,
      location: BIZ.location,
      name: str(lead.name),
      phone: str(lead.phone),
      email: str(lead.email),
    }),
  });
  if (!res.ok) {
    throw new Error(`GHL ${res.status}: ${await res.text()}`);
  }
}

async function sendTwilio(to: string[], body: string) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  if (!sid || !token || !from) throw new Error("Twilio credentials missing");

  // Twilio takes one recipient per request.
  for (const n of to) {
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString(
            "base64"
          )}`,
        },
        body: new URLSearchParams({ To: n, From: from, Body: body }),
      }
    );
    if (!res.ok) {
      throw new Error(`Twilio ${res.status}: ${await res.text()}`);
    }
  }
}

export async function POST(req: Request) {
  let lead: Lead;
  try {
    lead = (await req.json()) as Lead;
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  // Server-side honeypot — the client drops these too, but a bot posting
  // straight to the endpoint never runs the client check.
  if (str(lead.company)) return NextResponse.json({ ok: true });

  const name = str(lead.name);
  const email = str(lead.email);
  const phone = normaliseAuPhone(str(lead.phone));
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  if (!phone) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  lead.phone = phone;
  lead.lead_source = leadSource(lead);

  // Throttle only submissions that would actually send an SMS — a patient
  // retrying after a typo shouldn't burn their allowance.
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  if (rateLimited(ip)) {
    console.warn(`LEAD: rate limited ${ip}`);
    return NextResponse.json({ ok: false }, { status: 429 });
  }

  // Logged before anything is dispatched, so the lead is recoverable from the
  // platform logs even if every delivery channel fails.
  console.log("LEAD", JSON.stringify(lead));

  const smsTo = (process.env.LEAD_SMS_TO ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  const provider = (process.env.SMS_PROVIDER ?? "").toLowerCase();

  async function trySms() {
    if (!provider) {
      console.warn("LEAD: no SMS provider configured — skipped");
      return false;
    }
    const message = buildMessage(lead);
    if (provider === "ghl") {
      await sendGhl(message, lead);
      return true;
    }
    if (smsTo.length === 0) {
      console.warn("LEAD: no SMS recipient configured — skipped");
      return false;
    }
    if (provider === "clicksend") await sendClickSend(smsTo, message);
    else if (provider === "twilio") await sendTwilio(smsTo, message);
    else throw new Error(`Unknown SMS_PROVIDER "${provider}"`);
    return true;
  }

  // Independent channels — one failing must not stop the others, so they are
  // settled rather than awaited in sequence.
  const [emailResult, sheetResult, smsResult, ackResult] =
    await Promise.allSettled([
      sendEmail(lead),
      sendToSheet(lead),
      trySms(),
      sendAcknowledgement(lead),
    ]);

  const emailed = emailResult.status === "fulfilled" && emailResult.value;
  const saved = sheetResult.status === "fulfilled" && sheetResult.value;
  const texted = smsResult.status === "fulfilled" && smsResult.value;

  if (emailResult.status === "rejected") {
    console.error("LEAD: email failed", emailResult.reason);
  } else if (!emailResult.value) {
    console.warn("LEAD: no SMTP configured — email skipped");
  }
  if (sheetResult.status === "rejected") {
    console.error("LEAD: sheet append failed", sheetResult.reason);
  } else if (!sheetResult.value) {
    console.warn("LEAD: no SHEETS_WEBHOOK_URL — sheet skipped");
  }
  if (smsResult.status === "rejected") {
    console.error("LEAD: SMS failed", smsResult.reason);
  }
  if (ackResult.status === "rejected") {
    console.error("LEAD: patient acknowledgement failed", ackResult.reason);
  }

  // The patient always sees success — their details are captured, and a
  // delivery problem at our end is not theirs to see or retry.
  return NextResponse.json({ ok: true, emailed, saved, texted });
}
