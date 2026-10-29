/**
 * Maison Paliquey — API route Vercel
 * POST /api/reservation
 *
 * Reçoit une demande de devis / contact depuis les formulaires du site
 * (reservation.html, contact.html) et envoie un email à Karl via Resend.
 *
 * Variables d'environnement requises (Vercel → Settings → Environment) :
 *   RESEND_API_KEY        → clé API Resend (commence par "re_")
 *   RESEND_FROM           → expéditeur vérifié, ex. "Maison Paliquey <contact@maisonpaliquey.fr>"
 *   RESEND_TO             → destinataire interne, ex. "contact@maisonpaliquey.fr"
 *
 * Variables optionnelles (anti-spam) :
 *   TURNSTILE_SECRET_KEY  → clé secrète Cloudflare Turnstile. À activer EN MÊME
 *                           TEMPS que data-turnstile-sitekey sur le formulaire
 *                           de contact.html.
 *   ALLOWED_ORIGINS       → origines supplémentaires autorisées, séparées par
 *                           des virgules (le domaine principal est déjà inclus)
 *
 * Runtime : Node.js (Vercel Serverless Function standard)
 * Dépendance : aucune (fetch natif Node 18+)
 */

const ALLOWED_FIELDS = [
  "prenom", "nom", "email", "telephone",
  "type_client", "service", "message",
  "entreprise", "beneficiaire_locataire",
];

// Anti-spam : limite basique par IP (en mémoire — reset à chaque cold start)
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_MAX = 5;            // 5 envois max / IP / minute

function rateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, reset: now + RATE_LIMIT_WINDOW_MS };
  if (now > entry.reset) {
    entry.count = 0;
    entry.reset = now + RATE_LIMIT_WINDOW_MS;
  }
  entry.count += 1;
  rateLimitMap.set(ip, entry);
  return entry.count <= RATE_LIMIT_MAX;
}

// ─── Anti-spam (ajout 29/10/2026 — campagne « Nicolas Hocquet ») ───────────
// Les bots postent des messages rédigés par IA avec un lien vers une page
// piégée personnalisée (ex. monpartage.online/fr/loc/maisonpaliquey) et des
// adresses jetables (@prodmail.online). Stratégie :
//   • rejet silencieux (200 OK, rien n'est envoyé) pour le spam certain ;
//   • quarantaine pour le douteux : email tagué « [À vérifier] », liens
//     désactivés, PAS de prospect Supabase ni de notif Slack ;
//   • normal sinon.
// Le bot reçoit toujours 200 OK : il ne sait pas qu'il est filtré.

// Domaines d'email jetables / observés en spam. Ajouter ici au besoin.
const BLOCKED_EMAIL_DOMAINS = [
  "prodmail.online",
  "mailinator.com", "yopmail.com", "yopmail.fr", "guerrillamail.com",
  "10minutemail.com", "tempmail.com", "temp-mail.org", "trashmail.com",
  "sharklasers.com", "getnada.com", "dispostable.com", "maildrop.cc",
];

// Domaines observés dans les liens piégés — rejet direct s'ils apparaissent.
const BLOCKED_LINK_DOMAINS = ["monpartage.online", "mondocs.my.id"];

const ALLOWED_ORIGINS = [
  "https://www.maisonpaliquey.fr",
  "https://maisonpaliquey.fr",
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
];

const MIN_FILL_MS = 3_000;               // un humain met plus de 3 s à remplir
const MAX_FORM_AGE_MS = 24 * 3600_000;   // page ouverte depuis plus de 24 h

// Lien : http(s)://…, www.…, ou « domaine.tld/chemin »
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\/\S*/gi;

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "https:" && u.hostname.endsWith(".vercel.app"); // previews Vercel
  } catch { return false; }
}

function emailDomain(email) {
  return String(email || "").split("@").pop().toLowerCase().trim();
}

function textFields(data) {
  return [data.prenom, data.nom, data.entreprise, data.beneficiaire_locataire, data.message]
    .filter(Boolean).join("\n");
}

// Désactive les liens pour qu'ils ne soient plus cliquables dans l'email
function defang(str) {
  return String(str || "").replace(URL_RE, (m) =>
    m.replace(/^http/i, "hxxp").replace(/\./g, "[.]"));
}

async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return "off";
  if (!token) return "missing";
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: String(token), remoteip: ip }),
    });
    const j = await r.json();
    return j.success ? "ok" : "invalid";
  } catch (e) {
    console.warn("[anti-spam] Turnstile injoignable:", e);
    return "error"; // on ne bloque pas un vrai client si Cloudflare est en panne
  }
}

/**
 * Renvoie { verdict: "drop" | "quarantine" | "ok", reasons: [...] }
 */
async function assessSpam({ body, data, origin, ip }) {
  const reasons = [];
  let score = 0;
  const text = textFields(data);
  const lowerText = text.toLowerCase();

  // Rejets immédiats
  if (BLOCKED_EMAIL_DOMAINS.includes(emailDomain(data.email))) {
    return { verdict: "drop", reasons: [`email jetable (${emailDomain(data.email)})`] };
  }
  const badLink = BLOCKED_LINK_DOMAINS.find((d) => lowerText.includes(d));
  if (badLink) return { verdict: "drop", reasons: [`lien blacklisté (${badLink})`] };

  const ts = Number(body._ts);
  if (ts && Date.now() - ts < MIN_FILL_MS) {
    return { verdict: "drop", reasons: ["formulaire rempli en moins de 3 s"] };
  }

  const turnstile = await verifyTurnstile(body["cf-turnstile-response"], ip);
  if (turnstile === "invalid") return { verdict: "drop", reasons: ["captcha invalide"] };

  // Signaux cumulés
  const urls = text.match(URL_RE) || [];
  if (urls.length) { score += 2; reasons.push(`${urls.length} lien(s) dans le message`); }
  if (!ts) { score += 1; reasons.push("formulaire envoyé sans passer par la page"); }
  else if (Date.now() - ts > MAX_FORM_AGE_MS) { score += 1; reasons.push("page ouverte depuis plus de 24 h"); }
  if (!isAllowedOrigin(origin)) { score += 1; reasons.push(`origine inconnue (${origin || "absente"})`); }
  if (data.type_client === "professionnel" && !data.entreprise) {
    score += 1; reasons.push("professionnel sans nom d'établissement");
  }
  if (turnstile === "missing") { score += 1; reasons.push("captcha absent"); }

  if (score >= 3) return { verdict: "drop", reasons };
  if (score >= 1) return { verdict: "quarantine", reasons };
  return { verdict: "ok", reasons };
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function clientTypeLabel(type_client) {
  if (type_client === "professionnel") return "Professionnel";
  if (type_client === "proprietaire") return "Propriétaire (loueur)";
  return "Particulier";
}

function buildEmailHtml(data, spamReasons = null) {
  const rows = [
    ["Nom",              `${data.prenom || ""} ${data.nom || ""}`.trim() || "—"],
    ["Email",            data.email || "—"],
    ["Téléphone",        data.telephone || "—"],
    ["Type de client",   clientTypeLabel(data.type_client)],
    ["Service souhaité", data.service || "—"],
  ];
  if (data.type_client === "proprietaire" && data.beneficiaire_locataire) {
    rows.push(["Bénéficiaire locataire", data.beneficiaire_locataire]);
  }
  if (data.type_client === "professionnel" && data.entreprise) {
    rows.push(["Établissement", data.entreprise]);
  }
  const rowsHtml = rows.map(([k, v]) =>
    `<tr><td style="padding:8px 14px; background:#F4EFE8; font-weight:500; color:#1B2A4A; border-bottom:1px solid #E5DDD3;">${k}</td><td style="padding:8px 14px; color:#1B2A4A; border-bottom:1px solid #E5DDD3;">${escapeHtml(v)}</td></tr>`
  ).join("");

  return `<!doctype html>
<html lang="fr">
<body style="margin:0; padding:24px; font-family:-apple-system,Segoe UI,Arial,sans-serif; background:#FDFAF6; color:#1B2A4A;">
  <div style="max-width:600px; margin:0 auto; background:#ffffff; border:1px solid #E5DDD3; border-radius:16px; overflow:hidden;">
    <div style="background:#1B2A4A; color:#FDFAF6; padding:24px 28px;">
      <div style="font-family:Georgia,serif; font-size:14px; letter-spacing:0.14em; text-transform:uppercase; color:#C4A882; margin-bottom:6px;">Nouvelle demande</div>
      <h1 style="font-family:Georgia,serif; font-weight:300; font-size:26px; margin:0;">Maison Paliquey — Demande ${clientTypeLabel(data.type_client).toLowerCase()}</h1>
    </div>
    <div style="padding:28px;">
      ${spamReasons ? `<div style="margin:0 0 20px; padding:14px 18px; background:#FEF3C7; border:1px solid #F59E0B; border-radius:8px; font-size:13px; line-height:1.5; color:#78350F;"><strong>⚠ Message suspect — à vérifier avant de répondre.</strong><br>Ne cliquez sur aucun lien. Les liens ont été désactivés et ce contact n'a pas été ajouté à la prospection.<br>Motifs : ${escapeHtml(spamReasons.join(" · "))}</div>` : ""}
      <table style="width:100%; border-collapse:collapse; font-size:14px;">${rowsHtml}</table>
      <h2 style="font-family:Georgia,serif; font-weight:400; font-size:18px; margin:24px 0 10px; color:#1B2A4A;">Message</h2>
      <div style="padding:16px 18px; background:#F4EFE8; border-left:3px solid #C4A882; border-radius:8px; white-space:pre-wrap; font-size:14px; line-height:1.6;">${escapeHtml(data.message || "")}</div>
      <p style="margin:24px 0 0; font-size:12px; color:#6B7280;">Reçu via le site maisonpaliquey.fr — répondre directement à ${escapeHtml(data.email || "")} pour contacter ce client.</p>
    </div>
  </div>
</body>
</html>`;
}

export default async function handler(req, res) {
  // CORS : uniquement le site lui-même (et les previews Vercel)
  const origin = (req.headers.origin || "").toString();
  if (isAllowedOrigin(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });

  try {
    // Rate limit par IP
    const ip = (req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "unknown").toString().split(",")[0].trim();
    if (!rateLimit(ip)) {
      return res.status(429).json({ error: "Trop de demandes. Merci de réessayer dans une minute." });
    }

    // Parse body
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});

    // Honeypot anti-bot
    if (body._honey) return res.status(200).json({ ok: true }); // silencieux

    // Validation
    const data = {};
    for (const key of ALLOWED_FIELDS) {
      if (body[key]) data[key] = String(body[key]).slice(0, 2000);
    }
    if (!data.email || !data.message || !data.prenom) {
      return res.status(400).json({ error: "Champs obligatoires manquants (prénom, email, message)." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
      return res.status(400).json({ error: "Email invalide." });
    }

    // Filtre anti-spam
    const spam = await assessSpam({ body, data, origin, ip });
    if (spam.verdict === "drop") {
      console.warn("[anti-spam] rejeté:", spam.reasons.join(" · "), "| domaine:", emailDomain(data.email));
      return res.status(200).json({ ok: true }); // silencieux
    }
    const quarantine = spam.verdict === "quarantine";
    if (quarantine) {
      console.warn("[anti-spam] quarantaine:", spam.reasons.join(" · "), "| domaine:", emailDomain(data.email));
      for (const k of ["prenom", "nom", "entreprise", "beneficiaire_locataire", "message"]) {
        if (data[k]) data[k] = defang(data[k]);
      }
    }

    // Config Resend
    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.RESEND_FROM || "Maison Paliquey <contact@maisonpaliquey.fr>";
    const to = process.env.RESEND_TO || "contact@maisonpaliquey.fr";
    if (!apiKey) {
      console.error("RESEND_API_KEY manquante dans l'environnement Vercel.");
      return res.status(500).json({ error: "Configuration serveur incomplète." });
    }

    // Envoi via API Resend
    const subjectTag = data.type_client === "professionnel"
      ? "Pro"
      : (data.type_client === "proprietaire" ? "Propriétaire" : "Particulier");
    const subject = `${quarantine ? "[À vérifier] " : ""}[${subjectTag}] Demande de ${data.service || "contact"} — ${data.prenom} ${data.nom || ""}`.trim();
    const resendRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        from,
        to: [to],
        reply_to: data.email,
        subject,
        html: buildEmailHtml(data, quarantine ? spam.reasons : null),
      }),
    });

    if (!resendRes.ok) {
      const errTxt = await resendRes.text();
      console.error("Resend error:", resendRes.status, errTxt);
      return res.status(502).json({ error: "Échec de l'envoi de l'email." });
    }

    // ─── Création d'un lead dans la prospection ───────────────────
    // Toute demande de devis (particulier / propriétaire / pro) crée
    // un prospect en étape "lead" via Supabase REST (service role) +
    // une prospect_action initiale type "email".
    // L'échec de cette étape ne doit pas bloquer la réponse au visiteur
    // (l'email Resend, lui, a déjà été envoyé avec succès).
    // Message en quarantaine : pas de prospect ni de notif Slack
    if (quarantine) return res.status(200).json({ ok: true });

    try {
      const supaUrl = process.env.SUPABASE_URL;
      const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (supaUrl && supaKey) {
        const prospectId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const contactName = `${data.prenom || ""} ${data.nom || ""}`.trim() || null;

        // entreprise : varie selon le type de client
        let entrepriseValue;
        if (data.type_client === "professionnel") {
          entrepriseValue = data.entreprise || contactName || "(non renseigné)";
        } else if (data.type_client === "proprietaire") {
          entrepriseValue = "Propriétaire";
        } else {
          entrepriseValue = "Particulier";
        }

        // notes : source + service + type + message + (mention propriétaire si applicable)
        // — pour propriétaire, on ne met PAS la ligne générique "Type : propriétaire"
        //   pour éviter le doublon avec la ligne enrichie bénéficiaire qui suit.
        const notesParts = [
          `Source : site-vitrine (${data.service || "contact"})`,
        ];
        if (data.type_client === "proprietaire") {
          notesParts.push(
            data.beneficiaire_locataire
              ? `Type : propriétaire — bénéficiaire : ${data.beneficiaire_locataire}`
              : "Type : propriétaire — bénéficiaire à préciser"
          );
        } else {
          notesParts.push(`Type : ${clientTypeLabel(data.type_client)}`);
        }
        if (data.message) {
          notesParts.push(`\nMessage :\n${data.message}`);
        }
        const notesSource = notesParts.join("\n");

        const prospectPayload = {
          id: prospectId,
          entreprise: entrepriseValue,
          contact: contactName,
          email: data.email || null,
          telephone: data.telephone || null,
          etape: "lead",
          priorite: "moyenne",
          notes: notesSource,
        };
        const supaRes = await fetch(`${supaUrl}/rest/v1/prospects`, {
          method: "POST",
          headers: {
            apikey: supaKey,
            Authorization: `Bearer ${supaKey}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify(prospectPayload),
        });
        if (!supaRes.ok) {
          const errTxt = await supaRes.text();
          console.error("Supabase prospects insert failed:", supaRes.status, errTxt);
        } else {
          // Action initiale liée au prospect (best-effort, n'échoue pas la requête)
          try {
            const actionId = `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const actionPayload = {
              id: actionId,
              prospect_id: prospectId,
              type: "email",
              notes: "Demande de devis reçue depuis le site vitrine",
              auteur: "site-vitrine",
            };
            const actRes = await fetch(`${supaUrl}/rest/v1/prospect_actions`, {
              method: "POST",
              headers: {
                apikey: supaKey,
                Authorization: `Bearer ${supaKey}`,
                "Content-Type": "application/json",
                Prefer: "return=minimal",
              },
              body: JSON.stringify(actionPayload),
            });
            if (!actRes.ok) {
              const errTxt = await actRes.text();
              console.error("Supabase prospect_actions insert failed:", actRes.status, errTxt);
            }
          } catch (actErr) {
            console.error("Supabase prospect_action insert error:", actErr);
          }
        }

        // ─── Notification Slack (best-effort) ────────────────────────
        // On déclenche l'Edge Function notify_slack pour qu'une notif
        // tombe dans #02-locations-b2b (lead pro) ou #05-clients-questions
        // (lead particulier/propriétaire). Ne bloque jamais la réponse.
        try {
          const isPro = data.type_client === "professionnel";
          const slackEvent = isPro ? "nouveau_lead_b2b" : "nouveau_lead_b2c";
          const slackBody = {
            event: slackEvent,
            prospect_id: prospectId,
            source: `site-vitrine · ${data.service || "contact"}`,
            client_nom: contactName,
            entreprise: isPro ? entrepriseValue : null,
            email: data.email || null,
            telephone: data.telephone || null,
            message: data.message || null,
            client_type: data.type_client || "particulier",
          };
          // Appel direct à l'edge function via REST + service role
          fetch(`${supaUrl}/functions/v1/notify_slack`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${supaKey}`,
              apikey: supaKey,
            },
            body: JSON.stringify(slackBody),
          }).catch((slackErr) => {
            console.warn("[slack] notify_slack lead error:", slackErr);
          });
        } catch (slackErr) {
          console.warn("[slack] notify_slack lead exception:", slackErr);
        }
      } else {
        console.warn("SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY manquant — prospect non créé.");
      }
    } catch (supaErr) {
      console.error("Supabase prospect insert error:", supaErr);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("reservation handler error:", err);
    return res.status(500).json({ error: "Erreur serveur inattendue." });
  }
}
