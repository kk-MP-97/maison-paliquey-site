/* ==========================================================================
   Maison Paliquey — Site vitrine v1.0.0
   JS partagé : menu mobile, scroll reveal, formulaires, mise en surbrillance
   du lien actif. Zéro dépendance, ~1.5 KB minifié.
   ========================================================================== */
(function () {
  "use strict";

  // ---------------------------------------------------------------------
  // 1. Menu mobile — drawer fullscreen
  // ---------------------------------------------------------------------
  var toggle = document.querySelector(".mobile-toggle");
  var drawer = document.querySelector(".mobile-drawer");

  if (toggle && drawer) {
    // Accessibilité 2026-12-15 : drawer fermé = inert + aria-hidden (liens non tabulables),
    // focus sur le premier lien à l'ouverture, retour au burger à la fermeture.
    var setOpen = function (open, restoreFocus) {
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", open ? "Fermer le menu" : "Ouvrir le menu");
      drawer.setAttribute("data-open", String(open));
      drawer.setAttribute("aria-hidden", String(!open));
      if (open) { drawer.removeAttribute("inert"); } else { drawer.setAttribute("inert", ""); }
      document.body.style.overflow = open ? "hidden" : "";
      if (open) {
        var first = drawer.querySelector("a");
        if (first) setTimeout(function () { first.focus(); }, 50);
      } else if (restoreFocus) {
        toggle.focus();
      }
    };

    toggle.addEventListener("click", function () {
      setOpen(toggle.getAttribute("aria-expanded") !== "true", true);
    });

    // Fermer le drawer quand on clique sur un lien
    drawer.querySelectorAll("a").forEach(function (a) {
      a.addEventListener("click", function () { setOpen(false, false); });
    });

    // Fermer avec Escape
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && drawer.getAttribute("data-open") === "true") {
        setOpen(false, true);
      }
    });
  }

  // ---------------------------------------------------------------------
  // 2. Surligner le lien de nav de la page courante
  // ---------------------------------------------------------------------
  var path = window.location.pathname.replace(/\/$/, "") || "/";
  var pageName = path === "/" ? "index.html" : path.split("/").pop();
  document.querySelectorAll(".site-nav a, .mobile-drawer a").forEach(function (a) {
    var href = a.getAttribute("href") || "";
    var name = href.replace(/\/$/, "").split("/").pop() || "index.html";
    if (name === pageName || (pageName === "index.html" && (href === "/" || href === "index.html"))) {
      a.setAttribute("aria-current", "page");
    }
  });

  // ---------------------------------------------------------------------
  // 3. Scroll reveal — fade-in au scroll via IntersectionObserver
  // ---------------------------------------------------------------------
  if ("IntersectionObserver" in window) {
    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -50px 0px" }
    );
    document.querySelectorAll(".reveal").forEach(function (el) { observer.observe(el); });
  } else {
    document.querySelectorAll(".reveal").forEach(function (el) { el.classList.add("is-visible"); });
  }

  // ---------------------------------------------------------------------
  // 3bis. Affichage conditionnel des champs selon type_client
  //   - "entreprise" → visible si professionnel (et requis)
  //   - "beneficiaire_locataire" → visible si propriétaire (optionnel)
  // ---------------------------------------------------------------------
  document.querySelectorAll('select[name="type_client"]').forEach(function (sel) {
    var form = sel.closest('form');
    if (!form) return;
    var entrepriseGroup = form.querySelector('#f-entreprise-group');
    var entrepriseInput = entrepriseGroup ? entrepriseGroup.querySelector('input[name="entreprise"]') : null;
    var beneficiaireGroup = form.querySelector('#c-beneficiaire-group');
    var beneficiaireInput = beneficiaireGroup ? beneficiaireGroup.querySelector('input[name="beneficiaire_locataire"]') : null;
    function sync() {
      var isPro = sel.value === 'professionnel';
      var isProprio = sel.value === 'proprietaire';
      if (entrepriseGroup) {
        entrepriseGroup.hidden = !isPro;
        if (entrepriseInput) entrepriseInput.required = isPro;
      }
      if (beneficiaireGroup) {
        beneficiaireGroup.hidden = !isProprio;
        // champ optionnel — pas de required
        if (!isProprio && beneficiaireInput) beneficiaireInput.value = '';
      }
    }
    sel.addEventListener('change', sync);
    sync();
  });

  // ---------------------------------------------------------------------
  // 4. Formulaires — soumission AJAX vers /api/* (réservation & contact)
  // ---------------------------------------------------------------------
  document.querySelectorAll("form[data-endpoint]").forEach(function (form) {
    // Anti-spam : horodatage d'affichage du formulaire (un humain met > 3 s)
    var tsInput = document.createElement("input");
    tsInput.type = "hidden";
    tsInput.name = "_ts";
    tsInput.value = String(Date.now());
    form.appendChild(tsInput);

    // Anti-spam optionnel : Cloudflare Turnstile, activé seulement si la
    // clé publique est renseignée dans data-turnstile-sitekey
    var siteKey = form.getAttribute("data-turnstile-sitekey");
    if (siteKey) {
      var widget = document.createElement("div");
      widget.className = "cf-turnstile";
      widget.setAttribute("data-sitekey", siteKey);
      widget.setAttribute("data-language", "fr");
      widget.style.margin = "0 0 1rem";
      var submit = form.querySelector('[type="submit"]');
      form.insertBefore(widget, submit);
      if (!document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]')) {
        var s = document.createElement("script");
        s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js";
        s.async = true; s.defer = true;
        document.head.appendChild(s);
      }
    }

    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      var endpoint = form.getAttribute("data-endpoint");
      var feedback = form.querySelector(".form-feedback");
      var submitBtn = form.querySelector('[type="submit"]');
      var originalBtnText = submitBtn ? submitBtn.textContent : "";

      if (feedback) { feedback.removeAttribute("data-state"); feedback.textContent = ""; }
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Envoi en cours…"; }

      try {
        var data = Object.fromEntries(new FormData(form).entries());
        // Honeypot anti-spam
        if (data._honey) { throw new Error("spam"); }
        delete data._honey;

        var res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        });

        if (!res.ok) {
          var errData = await res.json().catch(function () { return {}; });
          throw new Error(errData.error || "Erreur serveur");
        }

        if (feedback) {
          feedback.setAttribute("data-state", "success");
          feedback.textContent = "Merci ! Votre demande a bien été envoyée. Nous vous répondons sous 24 h ouvrées.";
        }
        form.reset();
        tsInput.value = String(Date.now());
        if (window.turnstile && form.querySelector(".cf-turnstile")) {
          try { window.turnstile.reset(form.querySelector(".cf-turnstile")); } catch (_) {}
        }
      } catch (err) {
        if (feedback) {
          feedback.setAttribute("data-state", "error");
          feedback.textContent = "Désolé, l'envoi a échoué. Merci de réessayer ou de nous écrire directement à contact@maisonpaliquey.fr.";
        }
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalBtnText; }
      }
    });
  });

  // ---------------------------------------------------------------------
  // 5. Année automatique dans le footer
  // ---------------------------------------------------------------------
  var yearEl = document.querySelector("[data-year]");
  if (yearEl) { yearEl.textContent = new Date().getFullYear(); }
})();
