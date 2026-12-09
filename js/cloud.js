(() => {
  "use strict";

  const SCHEMA_VERSION = 19;
  const CACHE_PREFIX = "masa-user-cache-v1:";
  const PENDING_PREFIX = "masa-user-pending-v1:";
  const BASE_PREFIX = "masa-user-base-v1:";
  const LAST_USER_KEY = "masa-last-user-v1";
  const LAST_EMAIL_KEY = "masa-last-email-v1";
  const PAGE_SIZE = 1000;
  const BATCH_SIZE = 250;
  // MASA_SECURITY_CLOUD_GUARDS_V1
  const ALLOWED_TABLES = new Set([
    "profiles",
    "weigh_ins",
    "foods",
    "recipes",
    "recipe_ingredients",
    "diary_entries"
  ]);
  const MAX_SYNC_BYTES = 5_000_000;

  function checkedTable(table) {
    if (!ALLOWED_TABLES.has(table)) throw new Error(`Tabla no permitida: ${String(table)}`);
    return table;
  }

  function safeDbText(value, maxLength = 120, fallback = "") {
    const text = String(value ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLength);
    return text || fallback;
  }

  function safeDbNumber(value, min, max, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
  }

  function safeMeal(value) {
    return ["breakfast", "lunch", "snack", "dinner", "extras"].includes(value) ? value : "extras";
  }

  function safeKind(value) {
    return ["food", "recipe", "external"].includes(value) ? value : "food";
  }

  function assertSyncState(state) {
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new Error("El estado a sincronizar no es válido.");
    }
    const limits = [
      [state.weighIns, 10_000, "pesajes"],
      [state.foods, 5_000, "alimentos"],
      [state.recipes, 1_000, "recetas"]
    ];
    for (const [rows, maximum, label] of limits) {
      if (rows != null && (!Array.isArray(rows) || rows.length > maximum)) {
        throw new Error(`Cantidad inválida de ${label}.`);
      }
    }
    const diaryCount = Object.values(state.diary || {}).reduce(
      (total, entries) => total + (Array.isArray(entries) ? entries.length : 0),
      0
    );
    if (diaryCount > 100_000) throw new Error("El registro diario supera el límite permitido.");
    const bytes = new Blob([JSON.stringify(state)]).size;
    if (bytes > MAX_SYNC_BYTES) throw new Error("Los datos pendientes superan el tamaño máximo de sincronización.");
  }

  const SYNC_DELAY_MS = 700;
  const OPERATION_TIMEOUT_MS = 12_000;

  let client = null;
  let session = null;
  let authBound = false;
  let authStarted = false;
  let appBooted = false;
  let recoveryMode = /(?:^|[?#&])type=recovery(?:&|$)/.test(`${location.search}${location.hash}`);
  let pendingState = null;
  let syncTimer = null;
  let syncInFlight = null;
  let lastSyncError = null;
  let syncedSignatures = null;
  let syncedState = null;
  let syncedFoodMap = new Map();
  let syncedRecipeMap = new Map();
  let authStorage = null;
  let storageFailure = null;
  let loadingWatchdog = null;
  let authEventRevision = 0;
  let explicitSignOut = false;
  const memoryStorage = new Map();
  const sessionWaiters = [];

  const $ = selector => document.querySelector(selector);

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function configIsValid(config) {
    return Boolean(
      config?.supabaseUrl &&
      config?.supabaseKey &&
      !config.supabaseUrl.includes("TU-PROYECTO") &&
      !config.supabaseKey.includes("TU_PUBLISHABLE")
    );
  }

  function isNativeRuntime() {
    try {
      return Boolean(window.MASA_NATIVE?.isNative?.() || window.Capacitor?.isNativePlatform?.());
    } catch (_) {
      return false;
    }
  }

  function normalizeWebRedirectUrl(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    try {
      const url = new URL(raw, location.origin);
      if (!url.pathname.endsWith("/")) url.pathname += "/";
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch (_) {
      return raw;
    }
  }

  function getWebAuthRedirectUrl() {
    const configured = normalizeWebRedirectUrl(
      window.MASA_CONFIG?.authRedirectUrl ||
      window.MASA_CONFIG?.passwordResetUrl ||
      ""
    );
    if (configured) return configured;
    return normalizeWebRedirectUrl(`${location.origin}${location.pathname}`);
  }

  function getNativeAuthRedirectUrl() {
    return String(window.MASA_CONFIG?.nativeAuthRedirectUrl || "masa://auth/callback").trim();
  }

  // Los enlaces enviados por correo siempre vuelven a la versión web.
  // El deep link nativo se reserva únicamente para OAuth (Google), porque
  // los clientes de correo abren primero el enlace de verificación en un navegador.
  function getEmailAuthRedirectUrl() {
    return getWebAuthRedirectUrl();
  }

  function errorWithContext(source, kind, context, code = "") {
    const message = source?.message || String(source || context);
    const error = new Error(message, source instanceof Error ? { cause: source } : undefined);
    error.name = source?.name || "Error";
    error.code = source?.code || code || "";
    error.status = source?.status;
    error.masaKind = kind;
    error.masaContext = context;
    return error;
  }

  function logRealError(scope, context, error) {
    console.error(`[MASA][${scope}] ${context}`, error);
  }

  function withTimeout(operation, context, timeoutMs = OPERATION_TIMEOUT_MS) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(errorWithContext(
          new Error(`${context} superó el tiempo máximo de ${Math.round(timeoutMs / 1000)} segundos.`),
          "timeout",
          context,
          "MASA_TIMEOUT"
        ));
      }, timeoutMs);
    });
    return Promise.race([Promise.resolve(operation), timeout]).finally(() => clearTimeout(timer));
  }

  function noteStorageFailure(action, source) {
    storageFailure = errorWithContext(source, "storage", `No se pudo ${action} el almacenamiento local`, "MASA_STORAGE");
    logRealError("storage", storageFailure.masaContext, storageFailure);
    if (appBooted) setSyncStatus("error", "Sesión no persistente");
  }

  function getAuthStorage() {
    if (authStorage) return authStorage;
    authStorage = {
      getItem(key) {
        try {
          const value = window.localStorage.getItem(key);
          if (value !== null) memoryStorage.set(key, value);
          return value ?? memoryStorage.get(key) ?? null;
        } catch (error) {
          noteStorageFailure("leer", error);
          return memoryStorage.get(key) ?? null;
        }
      },
      setItem(key, value) {
        memoryStorage.set(key, value);
        try {
          window.localStorage.setItem(key, value);
        } catch (error) {
          noteStorageFailure("guardar", error);
        }
      },
      removeItem(key) {
        memoryStorage.delete(key);
        try {
          window.localStorage.removeItem(key);
        } catch (error) {
          noteStorageFailure("borrar", error);
        }
      }
    };
    return authStorage;
  }

  function getClient() {
    if (client) return client;
    if (!configIsValid(window.MASA_CONFIG)) {
      throw errorWithContext(
        new Error("Completá js/config.js con la URL y la Publishable key de Supabase."),
        "configuration",
        "Configuración de Supabase",
        "MASA_CONFIG"
      );
    }
    if (!window.supabase?.createClient) {
      throw errorWithContext(
        new Error("El paquete de Supabase no está disponible en esta compilación."),
        "configuration",
        "Carga del cliente de Supabase",
        "MASA_SUPABASE_MISSING"
      );
    }

    client = window.supabase.createClient(
      window.MASA_CONFIG.supabaseUrl,
      window.MASA_CONFIG.supabaseKey,
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: !isNativeRuntime(),
          storage: getAuthStorage()
        }
      }
    );
    return client;
  }

  function throwIfError(result, context, kind = "sync") {
    if (result?.error) throw errorWithContext(result.error, kind, context);
    return result?.data;
  }

  function currentUser() {
    const user = session?.user;
    if (!user) throw new Error("No hay un usuario autenticado.");
    return user;
  }

  function isOfflineSession() {
    return Boolean(session?.masaOffline);
  }

  function readLocalJson(key, action) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      noteStorageFailure(action, error);
      return null;
    }
  }

  function writeLocalJson(key, value, action) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      noteStorageFailure(action, error);
      return false;
    }
  }

  function removeLocalItem(key, action) {
    try {
      localStorage.removeItem(key);
    } catch (error) {
      noteStorageFailure(action, error);
    }
  }

  function rememberLoginEmail(email) {
    const normalized = String(email || "").trim();
    if (!normalized) return;
    try {
      localStorage.setItem(LAST_EMAIL_KEY, normalized);
    } catch (error) {
      noteStorageFailure("guardar el último correo", error);
    }
  }

  function readRememberedEmail() {
    try {
      return String(localStorage.getItem(LAST_EMAIL_KEY) || "").trim();
    } catch (error) {
      noteStorageFailure("leer el último correo", error);
      return "";
    }
  }

  function prefillLoginEmail() {
    const input = $("#auth-login-form")?.querySelector('input[name="email"]');
    if (input && !input.value) input.value = readRememberedEmail();
  }

  function rememberUser(user) {
    if (!user?.id) return;
    const email = String(user.email || "");
    writeLocalJson(LAST_USER_KEY, {
      id: String(user.id),
      email
    }, "guardar la identidad para el modo offline");
    rememberLoginEmail(email);
  }

  function forgetRememberedUser() {
    removeLocalItem(LAST_USER_KEY, "borrar la identidad offline");
  }

  function readRememberedUser() {
    const user = readLocalJson(LAST_USER_KEY, "leer la identidad offline");
    return user?.id ? { id: String(user.id), email: String(user.email || "") } : null;
  }

  function activateOfflineSession(fallbackUser = null) {
    const storedUser = readRememberedUser();
    const sourceUser = storedUser || fallbackUser;
    if (!sourceUser?.id) return null;

    const user = {
      id: String(sourceUser.id),
      email: String(sourceUser.email || "")
    };
    rememberUser(user);

    const queued = readLocalJson(`${PENDING_PREFIX}${user.id}`, "leer los cambios offline");
    if (queued) pendingState = clone(queued);

    session = {
      user: { ...user, offline: true },
      masaOffline: true
    };
    updateAccountUI();
    refreshAccountSecurity();
    resolveSessionWaiters();
    setSyncStatus(
      navigator.onLine ? "error" : "offline",
      navigator.onLine
        ? (queued ? "Sesión local · cambios pendientes" : "Sesión local · sin sincronizar")
        : (queued ? "Sin conexión · cambios pendientes" : "Sin conexión · modo local")
    );
    return session;
  }

  function setAuthMessage(text, isError = false) {
    const element = $("#auth-message");
    if (!element) return;
    element.textContent = text || "";
    element.classList.toggle("error", Boolean(isError));
  }

  function setAuthBusy(busy) {
    document.querySelectorAll("#auth-gate button, #auth-gate input").forEach(element => {
      element.disabled = Boolean(busy);
    });
    $("#auth-gate")?.classList.toggle("busy", Boolean(busy));
  }

  function showAuthMode(mode = "login") {
    clearLoadingWatchdog();
    const login = mode === "login";
    $("#auth-login-form")?.toggleAttribute("hidden", !login);
    $("#auth-signup-form")?.toggleAttribute("hidden", login);
    $("#auth-recovery-form")?.setAttribute("hidden", "");
    $("#auth-mode-login")?.classList.toggle("active", login);
    $("#auth-mode-signup")?.classList.toggle("active", !login);
    $("#auth-loading")?.setAttribute("hidden", "");
    $("#auth-forms")?.removeAttribute("hidden");
    setAuthMessage("");
    if (login) prefillLoginEmail();
  }

  function showRecoveryMode() {
    clearLoadingWatchdog();
    $("#auth-login-form")?.setAttribute("hidden", "");
    $("#auth-signup-form")?.setAttribute("hidden", "");
    $("#auth-recovery-form")?.removeAttribute("hidden");
    $("#auth-loading")?.setAttribute("hidden", "");
    $("#auth-forms")?.removeAttribute("hidden");
    setAuthMessage("Elegí una contraseña nueva para tu cuenta.");
  }

  function clearLoadingWatchdog() {
    clearTimeout(loadingWatchdog);
    loadingWatchdog = null;
  }

  function hideLoadingGate({ showForms = !session || recoveryMode, hideGate = Boolean(session && !recoveryMode) } = {}) {
    clearLoadingWatchdog();
    $("#auth-loading")?.setAttribute("hidden", "");
    if (showForms) $("#auth-forms")?.removeAttribute("hidden");
    if (hideGate) {
      const gate = $("#auth-gate");
      if (gate) gate.hidden = true;
    }
  }

  function showLoadingGate(text = "Cargando tus datos…") {
    const gate = $("#auth-gate");
    if (!gate) return;
    clearLoadingWatchdog();
    gate.hidden = false;
    $("#auth-forms")?.setAttribute("hidden", "");
    $("#auth-loading")?.removeAttribute("hidden");
    const label = $("#auth-loading-text");
    if (label) label.textContent = text;
    loadingWatchdog = setTimeout(() => {
      const error = errorWithContext(
        new Error("El cargador de autenticación alcanzó el tiempo máximo."),
        "timeout",
        "Pantalla de carga",
        "MASA_LOADING_TIMEOUT"
      );
      logRealError("auth", "Se cerró un cargador bloqueado", error);
      if (session && !recoveryMode) {
        hideLoadingGate({ showForms: false, hideGate: true });
      } else {
        showAuthMode("login");
        setAuthMessage("La operación demoró demasiado. Volvé a intentarlo.", true);
      }
    }, OPERATION_TIMEOUT_MS + 500);
  }

  function showFatalError(error) {
    logRealError("startup", "No se pudo completar la inicialización", error);
    const gate = $("#auth-gate");
    if (gate) gate.hidden = false;
    showAuthMode("login");
    setAuthMessage(humanizeAuthError(error), true);
  }

  function finishBoot() {
    appBooted = true;
    hideLoadingGate({ showForms: false, hideGate: true });
    document.body.classList.add("cloud-ready");
    updateAccountUI();
    if (storageFailure) setSyncStatus("error", "Sesión no persistente");
  }

  function updateAccountUI() {
    const email = session?.user?.email || "";
    const accountEmail = $("#account-email");
    if (accountEmail) accountEmail.textContent = email;
    const accountArea = $("#account-area");
    if (accountArea) accountArea.hidden = !email;
    const logoutButton = $("#logout-button");
    if (logoutButton) logoutButton.hidden = !email;
  }

  function setSyncStatus(kind, text) {
    const element = $("#sync-status");
    if (!element) return;
    element.dataset.status = kind;
    element.textContent = text;
  }

  function resolveSessionWaiters() {
    if (!session) return;
    while (sessionWaiters.length) sessionWaiters.shift()(session);
  }

  function handleSignedOut({ forgetIdentity = explicitSignOut } = {}) {
    window.MASA_NATIVE?.weightWidget?.setStatus({ ready: false, loggedDate: "" }).catch(() => {});
    if (forgetIdentity) {
      rememberLoginEmail(session?.user?.email || readRememberedUser()?.email || "");
      forgetRememberedUser();
    }
    explicitSignOut = false;
    session = null;
    pendingState = null;
    clearTimeout(syncTimer);
    syncTimer = null;
    updateAccountUI();
    if (appBooted) location.reload();
    else {
      const gate = $("#auth-gate");
      if (gate) gate.hidden = false;
      showAuthMode("login");
    }
  }

  function togglePasswordVisibility(button) {
    const field = button.closest(".password-field");
    const input = field?.querySelector("input");
    if (!input) return;

    const selectionStart = input.selectionStart;
    const selectionEnd = input.selectionEnd;
    const selectionDirection = input.selectionDirection;
    const nextVisible = input.type !== "text";

    input.type = nextVisible ? "text" : "password";
    button.setAttribute("aria-pressed", String(nextVisible));
    button.setAttribute("aria-label", nextVisible ? "Ocultar contraseña" : "Mostrar contraseña");
    input.focus({ preventScroll: true });
    if (selectionStart !== null && selectionEnd !== null) {
      const restoreSelection = () => {
        try { input.setSelectionRange(selectionStart, selectionEnd, selectionDirection || "none"); } catch (_) {}
      };
      restoreSelection();
      requestAnimationFrame(restoreSelection);
    }
  }

  function acceptSession(nextSession) {
    if (!nextSession?.user) {
      throw errorWithContext(
        new Error("Supabase no devolvió una sesión válida."),
        "auth",
        "Inicio de sesión",
        "MASA_NO_SESSION"
      );
    }
    session = nextSession;
    rememberUser(nextSession.user);
    updateAccountUI();
    refreshAccountSecurity();
    resolveSessionWaiters();
    if (!recoveryMode) hideLoadingGate({ showForms: false, hideGate: true });
    if (appBooted && navigator.onLine) {
      setTimeout(() => {
        resumeOnlineSync().catch(error => {
          logRealError("sync", "No se pudo reanudar la sincronización después de iniciar sesión", error);
        });
      }, 0);
    }
  }

  function getAccountProviders() {
    const user = session?.user;
    const providers = new Set();
    const primaryProvider = user?.app_metadata?.provider;
    if (primaryProvider) providers.add(String(primaryProvider));
    for (const provider of user?.app_metadata?.providers || []) providers.add(String(provider));
    for (const identity of user?.identities || []) {
      if (identity?.provider) providers.add(String(identity.provider));
    }
    return providers;
  }

  function refreshAccountSecurity() {
    const email = session?.user?.email || "";
    const emailElement = $("#security-account-email");
    if (emailElement) emailElement.textContent = email || "No disponible";

    const providers = getAccountProviders();
    const providerKnown = providers.size > 0;
    const hasEmailPassword = !providerKnown || providers.has("email");
    const passwordForm = $("#account-password-form");
    const providerNote = $("#account-provider-note");
    const description = $("#account-security-description");

    if (passwordForm) passwordForm.hidden = !hasEmailPassword;
    if (providerNote) {
      providerNote.hidden = hasEmailPassword;
      providerNote.textContent = hasEmailPassword
        ? ""
        : "Esta cuenta inicia sesión con Google. La contraseña se administra desde tu cuenta de Google.";
    }
    if (description) {
      description.textContent = hasEmailPassword
        ? "Cambiá la contraseña validando primero la contraseña actual."
        : "Tu acceso está vinculado a Google y no usa una contraseña propia de M.A.S.A.";
    }
  }

  function setAccountSecurityBusy(busy) {
    document.querySelectorAll("#account-password-form input, #account-password-form button").forEach(element => {
      element.disabled = Boolean(busy);
    });
  }

  function setAccountSecurityFeedback(text, isError = false) {
    const element = $("#account-security-feedback");
    if (!element) return;
    element.textContent = text || "";
    element.classList.toggle("error", Boolean(isError));
  }


  function readAuthParams(urlValue) {
    const url = new URL(String(urlValue || ""));
    const query = new URLSearchParams(url.search);
    const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
    const read = key => hash.get(key) || query.get(key) || "";
    return {
      accessToken: read("access_token"),
      refreshToken: read("refresh_token"),
      type: read("type"),
      error: read("error_description") || read("error")
    };
  }

  async function consumeNativeAuthUrl(urlValue) {
    if (!urlValue || !isNativeRuntime()) return false;
    let params;
    try {
      params = readAuthParams(urlValue);
    } catch (_) {
      return false;
    }
    if (params.error) throw errorWithContext(new Error(params.error), "auth", "Retorno de autenticación");
    if (!params.accessToken || !params.refreshToken) return false;

    if (params.type === "recovery") recoveryMode = true;
    const result = await withTimeout(
      getClient().auth.setSession({ access_token: params.accessToken, refresh_token: params.refreshToken }),
      "La apertura de la sesión desde Android"
    );
    if (result.error) throw errorWithContext(result.error, "auth", "Retorno de autenticación");
    if (result.data?.session) acceptSession(result.data.session);
    if (recoveryMode) {
      const gate = $("#auth-gate");
      if (gate) gate.hidden = false;
      showRecoveryMode();
    }
    return true;
  }

  async function signInWithGoogle() {
    const native = isNativeRuntime();
    const result = await withTimeout(
      getClient().auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: native ? getNativeAuthRedirectUrl() : getWebAuthRedirectUrl(),
          skipBrowserRedirect: native
        }
      }),
      "El inicio de sesión con Google"
    );
    if (result.error) throw errorWithContext(result.error, "auth", "Inicio con Google");
    if (native) {
      if (!result.data?.url) throw errorWithContext(new Error("Supabase no devolvió la dirección de Google."), "auth", "Inicio con Google");
      if (!window.MASA_NATIVE?.openAuthUrl) {
        throw errorWithContext(new Error("La compilación Android no incluye el puente de autenticación."), "configuration", "Inicio con Google");
      }
      await window.MASA_NATIVE.openAuthUrl(result.data.url);
    }
  }

  async function sendPasswordReset(email) {
    const result = await withTimeout(
      getClient().auth.resetPasswordForEmail(email, { redirectTo: getEmailAuthRedirectUrl() }),
      "El envío del enlace de recuperación"
    );
    if (result.error) throw errorWithContext(result.error, "auth", "Recuperación de contraseña");
  }

  function bindAuthUI() {
    if (authBound) return;
    authBound = true;
    prefillLoginEmail();

    $("#auth-mode-login")?.addEventListener("click", () => showAuthMode("login"));
    $("#auth-mode-signup")?.addEventListener("click", () => showAuthMode("signup"));
    document.querySelectorAll("[data-password-toggle]").forEach(button => {
      button.type = "button";
      button.addEventListener("click", () => togglePasswordVisibility(button));
    });

    document.querySelectorAll("[data-auth-google]").forEach(button => {
      button.addEventListener("click", async () => {
        setAuthBusy(true);
        setAuthMessage("");
        try {
          await signInWithGoogle();
          if (isNativeRuntime()) {
            setAuthMessage("Completá el acceso con Google y volverás automáticamente a M.A.S.A.");
          }
        } catch (error) {
          logRealError("auth", "Falló el inicio con Google", error);
          setAuthMessage(humanizeAuthError(error), true);
        } finally {
          setAuthBusy(false);
        }
      });
    });

    $("#auth-login-form")?.addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const emailInput = form.querySelector('input[name="email"]');
      const passwordInput = form.querySelector('input[name="password"]');
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      rememberLoginEmail(email);

      setAuthBusy(true);
      setAuthMessage("");
      showLoadingGate("Iniciando sesión…");
      try {
        const result = await withTimeout(
          getClient().auth.signInWithPassword({ email, password }),
          "El inicio de sesión"
        );
        if (result.error) throw errorWithContext(result.error, "auth", "Inicio de sesión");
        acceptSession(result.data?.session);
      } catch (error) {
        logRealError("auth", "Falló el inicio de sesión", error);
        if (session) return;
        updateAccountUI();
        showAuthMode("login");
        setAuthMessage(humanizeAuthError(error), true);
      } finally {
        setAuthBusy(false);
        hideLoadingGate({ showForms: !session || recoveryMode, hideGate: Boolean(session && !recoveryMode) });
      }
    });

    $("#auth-signup-form")?.addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const emailInput = form.querySelector('input[name="email"]');
      const passwordInput = form.querySelector('input[name="password"]');
      const nameInput = form.querySelector('input[name="name"]');
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      const name = nameInput.value.trim();

      setAuthBusy(true);
      setAuthMessage("");
      showLoadingGate("Creando la cuenta…");
      try {
        if (password.length < 10) {
          throw errorWithContext(
            new Error("La contraseña debe tener al menos 10 caracteres."),
            "validation",
            "Registro",
            "MASA_PASSWORD_LENGTH"
          );
        }
        const result = await withTimeout(
          getClient().auth.signUp({
            email,
            password,
            options: {
              emailRedirectTo: getEmailAuthRedirectUrl(),
              data: { name }
            }
          }),
          "El registro de la cuenta"
        );
        if (result.error) throw errorWithContext(result.error, "auth", "Registro");

        if (result.data?.session) {
          acceptSession(result.data.session);
        } else {
          showAuthMode("login");
          $("#auth-login-form").elements.email.value = email;
          setAuthMessage("Cuenta creada. Revisá tu correo para confirmarla y después iniciá sesión.");
        }
      } catch (error) {
        logRealError("auth", "Falló el registro", error);
        if (session) return;
        showAuthMode("signup");
        setAuthMessage(humanizeAuthError(error), true);
      } finally {
        setAuthBusy(false);
        hideLoadingGate({ showForms: !session || recoveryMode, hideGate: Boolean(session && !recoveryMode) });
      }
    });

    $("#forgot-password")?.addEventListener("click", async () => {
      const emailInput = $("#auth-login-form")?.querySelector('input[name="email"]');
      const email = emailInput?.value.trim() || "";
      if (!email) {
        setAuthMessage("Escribí tu correo antes de solicitar el enlace.", true);
        emailInput?.focus();
        return;
      }
      setAuthBusy(true);
      setAuthMessage("");
      try {
        await sendPasswordReset(email);
        setAuthMessage("Te enviamos un enlace para cambiar la contraseña.");
      } catch (error) {
        logRealError("auth", "Falló la recuperación de contraseña", error);
        setAuthMessage(humanizeAuthError(error), true);
      } finally {
        setAuthBusy(false);
      }
    });

    $("#auth-recovery-form")?.addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const passwordInput = form.querySelector('input[name="password"]');
      const password = passwordInput.value;

      setAuthBusy(true);
      setAuthMessage("");
      showLoadingGate("Actualizando la contraseña…");
      try {
        if (password.length < 10) {
          throw errorWithContext(
            new Error("La contraseña debe tener al menos 10 caracteres."),
            "validation",
            "Cambio de contraseña",
            "MASA_PASSWORD_LENGTH"
          );
        }
        const result = await withTimeout(
          getClient().auth.updateUser({ password }),
          "La actualización de contraseña"
        );
        if (result.error) throw errorWithContext(result.error, "auth", "Cambio de contraseña");
        recoveryMode = false;
        setAuthMessage("Contraseña actualizada.");
        if (session) acceptSession(session);
      } catch (error) {
        logRealError("auth", "Falló el cambio de contraseña", error);
        showRecoveryMode();
        setAuthMessage(humanizeAuthError(error), true);
      } finally {
        setAuthBusy(false);
        hideLoadingGate({ showForms: !session || recoveryMode, hideGate: Boolean(session && !recoveryMode) });
      }
    });

    $("#account-password-form")?.addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const currentPassword = form.elements.currentPassword.value;
      const newPassword = form.elements.newPassword.value;
      const confirmPassword = form.elements.confirmPassword.value;

      setAccountSecurityBusy(true);
      setAccountSecurityFeedback("");
      try {
        if (newPassword.length < 10) {
          throw errorWithContext(
            new Error("La contraseña nueva debe tener al menos 10 caracteres."),
            "validation",
            "Cambio de contraseña",
            "MASA_PASSWORD_LENGTH"
          );
        }
        if (newPassword !== confirmPassword) {
          throw errorWithContext(
            new Error("Las contraseñas nuevas no coinciden."),
            "validation",
            "Cambio de contraseña",
            "MASA_PASSWORD_MISMATCH"
          );
        }
        if (currentPassword === newPassword) {
          throw errorWithContext(
            new Error("La contraseña nueva debe ser diferente de la actual."),
            "validation",
            "Cambio de contraseña",
            "MASA_PASSWORD_UNCHANGED"
          );
        }
        const result = await withTimeout(
          getClient().auth.updateUser({
            password: newPassword,
            current_password: currentPassword
          }),
          "La actualización de contraseña"
        );
        if (result.error) throw errorWithContext(result.error, "auth", "Cambio de contraseña");
        form.reset();
        setAccountSecurityFeedback("Contraseña actualizada correctamente.");
        const toggle = $("#toggle-account-password");
        const panel = $("#account-password-manager");
        if (toggle && panel) {
          toggle.setAttribute("aria-expanded", "false");
          toggle.querySelector("i").textContent = "＋";
          panel.hidden = true;
        }
      } catch (error) {
        logRealError("auth", "Falló el cambio de contraseña desde Ajustes", error);
        setAccountSecurityFeedback(humanizeAuthError(error), true);
      } finally {
        setAccountSecurityBusy(false);
      }
    });

    $("#logout-button")?.addEventListener("click", async () => {
      rememberLoginEmail(session?.user?.email || readRememberedUser()?.email || "");
      explicitSignOut = true;
      forgetRememberedUser();
      await window.MASA_NATIVE?.weightWidget?.setStatus({ ready: false, loggedDate: "" }).catch(() => {});
      try {
        setSyncStatus("saving", "Guardando…");
        await withTimeout(flush(), "El guardado antes de cerrar sesión");
      } catch (error) {
        logRealError("sync", "No se completó el guardado antes de salir", error);
      }
      try {
        await withTimeout(getClient().auth.signOut({ scope: "local" }), "El cierre de sesión");
      } catch (error) {
        logRealError("auth", "Falló el cierre de sesión", error);
      }
      location.reload();
    });
  }

  function isInvalidSessionError(error) {
    const message = error?.message || String(error || "");
    return /jwt|token.*(?:expired|invalid)|issued at future|session.*invalid|bad_jwt/i.test(message);
  }

  function isNetworkError(error) {
    const message = error?.message || error?.cause?.message || String(error || "");
    return /network|fetch|offline|failed to fetch|load failed|internet disconnected/i.test(message);
  }

  function humanizeAuthError(error) {
    const message = error?.message || error?.cause?.message || String(error || "");
    const code = String(error?.code || error?.cause?.code || "").toLowerCase();
    const kind = error?.masaKind || "";

    if (kind === "storage" || code === "masa_storage") {
      return "No se pudo guardar la sesión en este dispositivo. El acceso puede funcionar, pero tendrás que iniciar sesión nuevamente al cerrar la aplicación.";
    }
    if (kind === "configuration" || code === "masa_supabase_missing") {
      return message;
    }
    if (code === "invalid_credentials" || (kind === "auth" && /invalid login credentials/i.test(message))) {
      return "Credenciales incorrectas";
    }
    if (code === "email_not_confirmed" || /email not confirmed/i.test(message)) {
      return "Primero confirmá la cuenta desde el correo que recibiste.";
    }
    if (code === "user_already_exists" || /user already registered|already been registered/i.test(message)) {
      return "Ya existe una cuenta con ese correo.";
    }
    if (/current password|password.*incorrect|invalid password/i.test(message)) {
      return "La contraseña actual no es correcta.";
    }
    if (code === "masa_password_length" || kind === "validation") return message;
    if (isInvalidSessionError(error)) return "La sesión guardada dejó de ser válida. Iniciá sesión de nuevo.";
    if (code === "masa_timeout" || code === "masa_loading_timeout" || kind === "timeout") {
      return isNativeRuntime()
        ? "Supabase no respondió dentro de 12 segundos en Android. Revisá la conexión del dispositivo y volvé a intentar."
        : "Supabase no respondió dentro de 12 segundos. Volvé a intentarlo.";
    }
    if (isNetworkError(error)) {
      return isNativeRuntime()
        ? "Android no pudo comunicarse con Supabase. Revisá la conexión del dispositivo; el detalle real quedó registrado en la consola de la aplicación."
        : "No se pudo comunicar con Supabase. Revisá tu conexión y volvé a intentar.";
    }
    if (kind === "auth") return `Supabase rechazó la operación: ${message}`;
    return message || "No se pudo completar el acceso.";
  }

  function handleAuthStateChange(event, nextSession) {
    if (nextSession?.user) {
      session = nextSession;
      rememberUser(nextSession.user);
      updateAccountUI();
      refreshAccountSecurity();
    }

    if (event === "PASSWORD_RECOVERY") {
      recoveryMode = true;
      const gate = $("#auth-gate");
      if (gate) gate.hidden = false;
      showRecoveryMode();
      return;
    }

    if (nextSession) {
      resolveSessionWaiters();
      if (!recoveryMode && appBooted) hideLoadingGate({ showForms: false, hideGate: true });
      return;
    }

    if (event === "SIGNED_OUT") {
      if (!explicitSignOut) {
        const localSession = activateOfflineSession(session?.user);
        if (localSession) {
          if (appBooted) hideLoadingGate({ showForms: false, hideGate: true });
          return;
        }
      }
      handleSignedOut({ forgetIdentity: explicitSignOut });
    }
  }

  async function startAuth() {
    if (authStarted) return session;
    authStarted = true;
    bindAuthUI();
    showLoadingGate("Comprobando la sesión…");

    try {
      const supabaseClient = getClient();
      supabaseClient.auth.onAuthStateChange((event, nextSession) => {
        authEventRevision += 1;
        handleAuthStateChange(event, nextSession);
      });

      if (isNativeRuntime()) {
        window.addEventListener("masa:native-auth-url", event => {
          consumeNativeAuthUrl(event.detail?.url).catch(error => {
            logRealError("auth", "Falló el retorno de autenticación en Android", error);
            const gate = $("#auth-gate");
            if (gate) gate.hidden = false;
            showAuthMode("login");
            setAuthMessage(humanizeAuthError(error), true);
          });
        });
        const launchUrl = await window.MASA_NATIVE?.getInitialAuthUrl?.();
        if (launchUrl) await consumeNativeAuthUrl(launchUrl);
      }

      const revisionBeforeGetSession = authEventRevision;
      const result = await withTimeout(supabaseClient.auth.getSession(), "La recuperación de la sesión");
      if (result.error) throw errorWithContext(result.error, "auth", "Recuperación de sesión");
      if (authEventRevision === revisionBeforeGetSession) {
        session = result.data?.session || null;
      }
      if (session?.user) rememberUser(session.user);
      if (!session) activateOfflineSession();
      updateAccountUI();
      refreshAccountSecurity();

      if (session && recoveryMode && !isOfflineSession()) {
        const gate = $("#auth-gate");
        if (gate) gate.hidden = false;
        showRecoveryMode();
      } else if (session) {
        resolveSessionWaiters();
      } else {
        showAuthMode("login");
        if (!navigator.onLine) {
          setAuthMessage("Necesitás conexión para iniciar sesión por primera vez.", true);
        }
      }
      return session;
    } catch (error) {
      logRealError("startup", "Falló la recuperación inicial de la sesión", error);

      const offlineSession = activateOfflineSession();
      if (offlineSession) return offlineSession;

      session = null;
      updateAccountUI();
      showAuthMode("login");
      setAuthMessage(
        !navigator.onLine ? "Necesitás conexión para iniciar sesión por primera vez." : humanizeAuthError(error),
        true
      );
      return null;
    } finally {
      hideLoadingGate({ showForms: !session || recoveryMode, hideGate: Boolean(session && !recoveryMode) });
    }
  }

  async function requireSession() {
    const current = await startAuth();
    if (current && (!recoveryMode || isOfflineSession())) return current;
    if (current && recoveryMode) {
      const gate = $("#auth-gate");
      if (gate) gate.hidden = false;
      showRecoveryMode();
      return new Promise(resolve => sessionWaiters.push(resolve));
    }

    const gate = $("#auth-gate");
    if (gate) gate.hidden = false;
    showAuthMode("login");
    return new Promise(resolve => sessionWaiters.push(resolve));
  }

  function cacheKey() {
    return `${CACHE_PREFIX}${currentUser().id}`;
  }

  function pendingKey() {
    return `${PENDING_PREFIX}${currentUser().id}`;
  }

  function baseKey() {
    return `${BASE_PREFIX}${currentUser().id}`;
  }

  function cacheState(state) {
    writeLocalJson(cacheKey(), state, "guardar los datos locales");
  }

  function readCachedState() {
    return readLocalJson(pendingKey(), "leer los cambios pendientes") || readLocalJson(cacheKey(), "leer los datos locales");
  }

  function hasDurableWeights(rows) {
    if (!session?.user || !Array.isArray(rows)) return false;
    const pending = readPersistedPendingState();
    const confirmed = readCachedSyncedState();
    return rows.every(row => [pending, confirmed].some(snapshot =>
      snapshot?.weighIns?.some(item => item.date === row.date && Number(item.weight) === row.weight)));
  }

  function cacheSyncedState(state) {
    syncedState = clone(state);
    writeLocalJson(baseKey(), syncedState, "guardar la base de sincronización");
  }

  function readCachedSyncedState() {
    return readLocalJson(baseKey(), "leer la base de sincronización");
  }

  function persistPendingState(state) {
    cacheState(state);
    writeLocalJson(pendingKey(), state, "guardar los cambios pendientes");
  }

  function readPersistedPendingState() {
    return readLocalJson(pendingKey(), "leer los cambios pendientes");
  }

  function clearPersistedPendingState() {
    removeLocalItem(pendingKey(), "borrar los cambios ya sincronizados");
  }

  async function fetchPaged(table, columns, apply = query => query) {
    const rows = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      let query = getClient().from(checkedTable(table)).select(columns).range(from, from + PAGE_SIZE - 1);
      query = apply(query);
      const data = throwIfError(await query, `No se pudo leer ${table}`) || [];
      rows.push(...data);
      if (data.length < PAGE_SIZE) break;
    }
    return rows;
  }

  async function loadUserStateFromRemote() {
    const user = currentUser();
    const [profileResult, weighRows, foodRows, recipeRows, ingredientRows, diaryRows] = await Promise.all([
      getClient().from("profiles").select("*").eq("user_id", user.id).maybeSingle(),
      fetchPaged("weigh_ins", "*", query => query.eq("user_id", user.id).order("logged_on")),
      fetchPaged("foods", "*", query => query.eq("owner_id", user.id).order("name")),
      fetchPaged("recipes", "*", query => query.eq("user_id", user.id).order("name")),
      fetchPaged("recipe_ingredients", "*", query => query.eq("user_id", user.id).order("position")),
      fetchPaged("diary_entries", "*", query => query.eq("user_id", user.id).order("entry_date").order("created_at"))
    ]);

    const profileRow = throwIfError(profileResult, "No se pudo cargar el perfil");
    const profileData = decodeProfileData(profileRow?.profile_data);
    const ingredientsByRecipe = new Map();
    ingredientRows.forEach(row => {
      if (!ingredientsByRecipe.has(row.recipe_id)) ingredientsByRecipe.set(row.recipe_id, []);
      ingredientsByRecipe.get(row.recipe_id).push(ingredientFromRow(row));
    });

    const state = {
      version: profileRow?.schema_version || SCHEMA_VERSION,
      configured: Boolean(profileRow?.configured),
      profile: profileData.profile,
      weighIns: weighRows.map(row => ({
        ...(plainObject(row.metadata) ? row.metadata : {}),
        id: row.legacy_id || row.id,
        date: row.logged_on,
        weight: Number(row.weight_kg)
      })),
      foods: foodRows.map(foodFromRow),
      recipes: recipeRows.map(row => recipeFromRow(row, ingredientsByRecipe.get(row.id) || [])),
      diary: diaryFromRows(diaryRows),
      completedDays: profileData.completedDays,
      foodUsage: profileData.foodUsage,
      catalogOverrides: profileData.catalogOverrides,
      calibrationHistory: profileData.calibrationHistory,
      lastCheckinDate: profileData.lastCheckinDate
    };

    const hasData = Boolean(
      state.configured ||
      weighRows.length || foodRows.length || recipeRows.length || diaryRows.length ||
      Object.keys(state.profile || {}).length
    );
    return {
      state,
      hasData,
      fromCache: false,
      signatures: stateSignatures(state),
      foodMap: new Map(foodRows.map(row => [String(row.legacy_id || row.id), row.id])),
      recipeMap: new Map(recipeRows.map(row => [String(row.legacy_id || row.id), row.id]))
    };
  }

  async function loadUserState(options = {}) {
    const silent = Boolean(options.silent);
    const reportStatus = (...args) => {
      if (!silent) setSyncStatus(...args);
    };
    reportStatus("loading", "Cargando datos…");

    const persistedPending = readPersistedPendingState();
    if (persistedPending) pendingState = clone(persistedPending);
    if (!syncedState) syncedState = readCachedSyncedState();
    const localState = pendingState || readCachedState();

    if ((!navigator.onLine || isOfflineSession()) && localState) {
      reportStatus(
        navigator.onLine ? "error" : "offline",
        navigator.onLine
          ? (pendingState ? "Sesión local · cambios pendientes" : "Sesión local · datos locales")
          : (pendingState ? "Sin conexión · cambios pendientes" : "Sin conexión · datos locales")
      );
      return {
        state: localState,
        hasData: true,
        fromCache: true,
        pendingSync: Boolean(pendingState)
      };
    }

    if (pendingState && navigator.onLine && !isOfflineSession()) {
      try {
        await runPendingSync();
      } catch (error) {
        logRealError("sync", "No se pudieron enviar los cambios offline antes de cargar", error);
        const safeLocalState = pendingState || readPersistedPendingState() || localState;
        if (safeLocalState) {
          reportStatus("error", "Datos locales · sincronización pendiente");
          return { state: safeLocalState, hasData: true, fromCache: true, error, pendingSync: true };
        }
      }
    }

    try {
      const result = await withTimeout(loadUserStateFromRemote(), "La carga de datos del usuario");
      syncedSignatures = result.signatures;
      syncedFoodMap = result.foodMap;
      syncedRecipeMap = result.recipeMap;
      cacheSyncedState(result.state);
      cacheState(result.state);
      reportStatus("saved", "Guardado");
      return result;
    } catch (error) {
      logRealError("sync", "Falló la carga de datos del usuario", error);
      if (isInvalidSessionError(error) && !isOfflineSession()) {
        activateOfflineSession(session?.user);
      }

      const cached = readPersistedPendingState() || readCachedState();
      if (cached) {
        const offline = !navigator.onLine || isOfflineSession() || isNetworkError(error);
        reportStatus(
          offline ? "offline" : "error",
          offline ? "Sin conexión · datos locales" : "Datos locales · error de sincronización"
        );
        return {
          state: cached,
          hasData: true,
          fromCache: true,
          error,
          pendingSync: Boolean(readPersistedPendingState())
        };
      }

      reportStatus("error", "No se pudieron cargar los datos");
      throw errorWithContext(
        error,
        "sync",
        "Carga de datos del usuario",
        error?.code || "MASA_SYNC_LOAD"
      );
    }
  }

  function decodeProfileData(raw) {
    const data = plainObject(raw) ? raw : {};
    const wrapped = plainObject(data.profile);
    return {
      profile: wrapped ? data.profile : data,
      completedDays: wrapped && plainObject(data.completedDays) ? data.completedDays : {},
      foodUsage: wrapped && plainObject(data.foodUsage) ? data.foodUsage : {},
      catalogOverrides: wrapped && plainObject(data.catalogOverrides) ? data.catalogOverrides : {},
      calibrationHistory: wrapped && Array.isArray(data.calibrationHistory) ? data.calibrationHistory : [],
      lastCheckinDate: wrapped ? String(data.lastCheckinDate || "") : ""
    };
  }

  function foodFromRow(row) {
    const metadata = plainObject(row.metadata) ? clone(row.metadata) : {};
    return {
      ...metadata,
      id: row.legacy_id || metadata.id || row.id,
      cloudId: row.id,
      kind: "food",
      name: row.name,
      brand: row.brand || metadata.brand || "",
      serving: row.serving_text || metadata.serving || "1 porción",
      servingAmount: nullableNumber(row.serving_amount, metadata.servingAmount),
      servingUnit: row.serving_unit || metadata.servingUnit || "serving",
      servingUnitCustom: row.serving_unit_custom || metadata.servingUnitCustom || "",
      calories: Number(row.calories),
      protein: Number(row.protein),
      fat: Number(row.fat),
      carbs: Number(row.carbs)
    };
  }

  function ingredientFromRow(row) {
    const metadata = plainObject(row.metadata) ? clone(row.metadata) : {};
    return {
      ...metadata,
      id: metadata.id || row.id,
      cloudId: row.id,
      sourceId: metadata.sourceId || metadata.foodId || "",
      foodId: metadata.foodId || "",
      kind: metadata.kind || "food",
      name: row.ingredient_name,
      amount: Number(row.quantity),
      unit: row.quantity_unit || metadata.unit || "serving",
      serving: metadata.serving || "",
      calories: Number(row.calories),
      protein: Number(row.protein),
      fat: Number(row.fat),
      carbs: Number(row.carbs)
    };
  }

  function recipeFromRow(row, ingredients) {
    const metadata = plainObject(row.metadata) ? clone(row.metadata) : {};
    return {
      ...metadata,
      id: row.legacy_id || metadata.id || row.id,
      cloudId: row.id,
      kind: "recipe",
      name: row.name,
      recipeYield: Number(row.yield_amount),
      recipeYieldUnit: row.yield_unit || metadata.recipeYieldUnit || "serving",
      recipeYieldUnitCustom: row.yield_unit_custom || metadata.recipeYieldUnitCustom || "",
      recipeServingAmount: nullableNumber(row.serving_amount, metadata.recipeServingAmount || 1),
      serving: metadata.serving || "1 porción",
      servingAmount: nullableNumber(row.serving_amount, metadata.servingAmount || 1),
      servingUnit: row.yield_unit || metadata.servingUnit || "serving",
      servingUnitCustom: row.yield_unit_custom || metadata.servingUnitCustom || "",
      calories: Number(row.calories),
      protein: Number(row.protein),
      fat: Number(row.fat),
      carbs: Number(row.carbs),
      ingredients
    };
  }

  function diaryFromRows(rows) {
    return rows.reduce((result, row) => {
      if (!result[row.entry_date]) result[row.entry_date] = [];
      const metadata = plainObject(row.metadata) ? clone(row.metadata) : {};
      result[row.entry_date].push({
        ...metadata,
        id: row.legacy_id || metadata.id || row.id,
        cloudId: row.id,
        meal: row.meal,
        name: row.name,
        kind: row.kind,
        serving: row.serving_text || metadata.serving || "1 porción",
        servingAmount: nullableNumber(row.serving_amount, metadata.servingAmount || 1),
        servingUnit: row.serving_unit || metadata.servingUnit || "serving",
        servingUnitCustom: row.serving_unit_custom || metadata.servingUnitCustom || "",
        quantity: metadata.entryMode === "calories" ? 0 : Number(row.quantity),
        quantityUnit: row.quantity_unit || metadata.quantityUnit || "",
        calories: Number(row.calories),
        protein: Number(row.protein),
        fat: Number(row.fat),
        carbs: Number(row.carbs)
      });
      return result;
    }, {});
  }

  async function loadGlobalFoodsFromRemote() {
    const rows = await fetchPaged(
      "foods",
      "id,external_id,source,name,brand,serving_text,serving_amount,serving_unit,serving_unit_custom,calories,protein,fat,carbs,metadata",
      query => query.is("owner_id", null).eq("is_active", true).order("name")
    );

    return rows.map(globalFoodFromRow).filter(Boolean);
  }

  async function loadGlobalFoods() {
    return withTimeout(loadGlobalFoodsFromRemote(), "La carga del catálogo general");
  }

  function globalFoodFromRow(row) {
    const metadata = plainObject(row.metadata) ? clone(row.metadata) : {};
    if (plainObject(metadata.per100g)) return metadata;

    const metricQuantity = positiveNumber(row.serving_amount, 100);
    const factor = 100 / metricQuantity;
    return {
      ...metadata,
      id: row.external_id || metadata.id || row.id,
      name: row.name,
      aliases: Array.isArray(metadata.aliases) ? metadata.aliases : [],
      sourceName: metadata.sourceName || row.brand || "",
      per100g: {
        calories: Number(row.calories) * factor,
        protein: Number(row.protein) * factor,
        fat: Number(row.fat) * factor,
        carbs: Number(row.carbs) * factor
      },
      serving: {
        ...(plainObject(metadata.serving) ? metadata.serving : {}),
        metric: { unit: "g", quantity: metricQuantity }
      }
    };
  }

  function scheduleStateSync(state) {
    pendingState = clone(state);
    persistPendingState(pendingState);
    lastSyncError = null;
    const online = navigator.onLine && !isOfflineSession();
    setSyncStatus(online ? "pending" : "offline", online ? "Cambios pendientes" : "Sin conexión · pendiente");
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      runPendingSync().catch(() => {});
    }, SYNC_DELAY_MS);
  }

  async function replaceState(state) {
    pendingState = clone(state);
    persistPendingState(pendingState);
    clearTimeout(syncTimer);
    syncTimer = null;
    await runPendingSync();
  }

  async function runPendingSync() {
    if (syncInFlight) return syncInFlight;
    if (!pendingState) pendingState = readPersistedPendingState();
    if (!pendingState) return;

    if (!navigator.onLine || isOfflineSession()) {
      persistPendingState(pendingState);
      setSyncStatus("offline", "Sin conexión · pendiente");
      return;
    }

    const snapshot = clone(pendingState);
    pendingState = null;
    setSyncStatus("saving", "Guardando…");

    syncInFlight = withTimeout(syncState(snapshot), "La sincronización con Supabase")
      .then(mergedState => {
        lastSyncError = null;
        cacheSyncedState(mergedState);

        if (pendingState) {
          pendingState = mergeCloudStates(snapshot, pendingState, mergedState);
          persistPendingState(pendingState);
        } else {
          cacheState(mergedState);
          clearPersistedPendingState();
          notifyCloudState(mergedState, "sync");
        }

        setSyncStatus(pendingState ? "pending" : "saved", pendingState ? "Cambios pendientes" : "Guardado");
        return mergedState;
      })
      .catch(error => {
        lastSyncError = error;
        if (!pendingState) pendingState = snapshot;
        persistPendingState(pendingState);
        setSyncStatus(
          navigator.onLine ? "error" : "offline",
          navigator.onLine ? "No se pudo guardar · queda pendiente" : "Sin conexión · pendiente"
        );
        throw error;
      })
      .finally(() => {
        syncInFlight = null;
        if (pendingState && !lastSyncError && navigator.onLine && !isOfflineSession()) {
          scheduleStateSync(pendingState);
        }
      });

    return syncInFlight;
  }

  async function flush() {
    clearTimeout(syncTimer);
    syncTimer = null;
    if (syncInFlight) await syncInFlight;
    if (pendingState) await runPendingSync();
  }

  function mergeCloudStates(base, local, remote) {
    if (!window.MASA_SYNC_MERGE?.threeWayMergeState) {
      throw new Error("No se cargó el módulo de sincronización de MASA.");
    }
    return window.MASA_SYNC_MERGE.threeWayMergeState(base || {}, local || {}, remote || {});
  }

  function notifyCloudState(state, source) {
    try {
      if (typeof window.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
      window.dispatchEvent(new CustomEvent("masa:cloud-state", {
        detail: { state: clone(state), source: String(source || "cloud") }
      }));
    } catch (_) {}
  }

  function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function collectionDiff(beforeValues, afterValues, keyOf) {
    const before = new Map();
    const after = new Map();
    (Array.isArray(beforeValues) ? beforeValues : []).forEach(value => {
      const key = keyOf(value);
      if (key) before.set(key, value);
    });
    (Array.isArray(afterValues) ? afterValues : []).forEach(value => {
      const key = keyOf(value);
      if (key) after.set(key, value);
    });
    return {
      changed: [...after.entries()]
        .filter(([key, value]) => !before.has(key) || !sameJson(before.get(key), value))
        .map(([, value]) => value),
      deleted: [...before.keys()].filter(key => !after.has(key))
    };
  }

  function flattenDiary(diary) {
    const rows = [];
    Object.entries(plainObject(diary) ? diary : {}).forEach(([date, entries]) => {
      (Array.isArray(entries) ? entries : []).forEach(entry => rows.push({ ...entry, __masaEntryDate: date }));
    });
    return rows;
  }

  function emptyMergeBase() {
    return {
      version: SCHEMA_VERSION,
      configured: false,
      profile: {},
      weighIns: [],
      foods: [],
      recipes: [],
      diary: {},
      completedDays: {},
      foodUsage: {},
      catalogOverrides: {},
      calibrationHistory: [],
      lastCheckinDate: ""
    };
  }

  async function syncState(localState) {
    assertSyncState(localState);
    const user = currentUser();

    // Se vuelve a leer Supabase inmediatamente antes de escribir para no partir
    // de una copia vieja de otro dispositivo.
    const remote = await loadUserStateFromRemote();
    const base = syncedState || readCachedSyncedState() || emptyMergeBase();
    const merged = mergeCloudStates(base, localState, remote.state);
    assertSyncState(merged);

    syncedSignatures = remote.signatures;
    syncedFoodMap = remote.foodMap;
    syncedRecipeMap = remote.recipeMap;

    const remoteSignatures = stateSignatures(remote.state);
    const mergedSignatures = stateSignatures(merged);

    if (mergedSignatures.profile !== remoteSignatures.profile) {
      await syncProfile(user.id, merged);
    }

    const weighDiff = collectionDiff(
      remote.state.weighIns,
      merged.weighIns,
      item => String(item?.date || item?.id || "")
    );
    if (weighDiff.changed.length || weighDiff.deleted.length) {
      await syncWeighIns(user.id, weighDiff.changed, weighDiff.deleted);
    }

    const foodDiff = collectionDiff(
      remote.state.foods,
      merged.foods,
      item => String(item?.id || "")
    );
    if (foodDiff.changed.length || foodDiff.deleted.length) {
      syncedFoodMap = await syncFoods(user.id, foodDiff.changed, foodDiff.deleted, syncedFoodMap);
    }

    const recipeDiff = collectionDiff(
      remote.state.recipes,
      merged.recipes,
      item => String(item?.id || "")
    );
    if (recipeDiff.changed.length || recipeDiff.deleted.length) {
      syncedRecipeMap = await syncRecipes(
        user.id,
        recipeDiff.changed,
        recipeDiff.deleted,
        syncedFoodMap,
        syncedRecipeMap
      );
    }

    const diaryDiff = collectionDiff(
      flattenDiary(remote.state.diary),
      flattenDiary(merged.diary),
      item => String(item?.id || "")
    );
    if (diaryDiff.changed.length || diaryDiff.deleted.length) {
      await syncDiary(user.id, diaryDiff.changed, diaryDiff.deleted, syncedFoodMap, syncedRecipeMap);
    }

    syncedState = clone(merged);
    syncedSignatures = stateSignatures(merged);
    return merged;
  }

  function stateSignatures(state) {
    return {
      profile: JSON.stringify({
        version: state.version,
        configured: state.configured,
        profile: state.profile || {},
        completedDays: state.completedDays || {},
        foodUsage: state.foodUsage || {},
        catalogOverrides: state.catalogOverrides || {},
        calibrationHistory: state.calibrationHistory || [],
        lastCheckinDate: state.lastCheckinDate || ""
      }),
      weighIns: JSON.stringify(state.weighIns || []),
      foods: JSON.stringify(state.foods || []),
      recipes: JSON.stringify(state.recipes || []),
      diary: JSON.stringify(state.diary || {})
    };
  }

  async function syncProfile(userId, state) {
    const profile = plainObject(state.profile) ? state.profile : {};
    const row = {
      user_id: userId,
      display_name: safeDbText(profile.name || session?.user?.user_metadata?.name, 120) || null,
      configured: Boolean(state.configured),
      schema_version: Number(state.version) || SCHEMA_VERSION,
      profile_data: {
        profile,
        completedDays: plainObject(state.completedDays) ? state.completedDays : {},
        foodUsage: plainObject(state.foodUsage) ? state.foodUsage : {},
        catalogOverrides: plainObject(state.catalogOverrides) ? state.catalogOverrides : {},
        calibrationHistory: Array.isArray(state.calibrationHistory) ? state.calibrationHistory : [],
        lastCheckinDate: state.lastCheckinDate || ""
      },
      migration_completed_at: new Date().toISOString()
    };
    throwIfError(
      await getClient().from("profiles").upsert(row, { onConflict: "user_id" }),
      "No se pudo guardar el perfil"
    );
  }

  async function deleteOwnedValues(table, ownerColumn, ownerId, valueColumn, values, context) {
    for (const batch of chunks([...new Set(values.map(String).filter(Boolean))], BATCH_SIZE)) {
      if (!batch.length) continue;
      throwIfError(
        await getClient().from(checkedTable(table)).delete().eq(ownerColumn, ownerId).in(valueColumn, batch),
        context
      );
    }
  }

  async function syncWeighIns(userId, weighIns, deletedDates = []) {
    await deleteOwnedValues(
      "weigh_ins",
      "user_id",
      userId,
      "logged_on",
      deletedDates,
      "No se pudieron borrar los pesajes eliminados"
    );

    const rows = weighIns.map(item => ({
      user_id: userId,
      legacy_id: safeDbText(item.id || crypto.randomUUID(), 160),
      logged_on: item.date,
      weight_kg: safeDbNumber(item.weight, 20, 400, 0),
      metadata: item
    }));

    for (const batch of chunks(rows, BATCH_SIZE)) {
      throwIfError(
        await getClient().from("weigh_ins").upsert(batch, { onConflict: "user_id,logged_on" }),
        "No se pudieron guardar los pesajes"
      );
    }
  }

  async function syncFoods(userId, foods, deletedIds = [], currentMap = new Map()) {
    const foodMap = new Map(currentMap);
    await deleteOwnedValues(
      "foods",
      "owner_id",
      userId,
      "legacy_id",
      deletedIds,
      "No se pudieron borrar los alimentos eliminados"
    );
    deletedIds.forEach(id => foodMap.delete(String(id)));

    const rows = foods.map(food => ({
      owner_id: userId,
      legacy_id: String(food.id || crypto.randomUUID()),
      source: "user",
      name: safeDbText(food.name, 120, "Alimento"),
      brand: safeDbText(food.brand, 80) || null,
      serving_text: safeDbText(food.serving, 120) || null,
      serving_amount: numberOrNull(food.servingAmount),
      serving_unit: safeDbText(food.servingUnit, 40) || null,
      serving_unit_custom: safeDbText(food.servingUnitCustom, 40) || null,
      calories: safeDbNumber(food.calories, 0, 10000, 0),
      protein: safeDbNumber(food.protein, 0, 10000, 0),
      fat: safeDbNumber(food.fat, 0, 10000, 0),
      carbs: safeDbNumber(food.carbs, 0, 10000, 0),
      is_active: true,
      metadata: food
    }));

    for (const batch of chunks(rows, BATCH_SIZE)) {
      const saved = throwIfError(
        await getClient().from("foods").upsert(batch, { onConflict: "owner_id,legacy_id" }).select("id,legacy_id"),
        "No se pudieron guardar los alimentos"
      ) || [];
      saved.forEach(row => foodMap.set(String(row.legacy_id), row.id));
    }
    return foodMap;
  }

  async function syncRecipes(userId, recipes, deletedIds = [], foodMap, currentMap = new Map()) {
    const recipeMap = new Map(currentMap);
    await deleteOwnedValues(
      "recipes",
      "user_id",
      userId,
      "legacy_id",
      deletedIds,
      "No se pudieron borrar las recetas eliminadas"
    );
    deletedIds.forEach(id => recipeMap.delete(String(id)));

    const rows = recipes.map(recipe => ({
      user_id: userId,
      legacy_id: String(recipe.id || crypto.randomUUID()),
      name: safeDbText(recipe.name, 120, "Receta"),
      yield_amount: safeDbNumber(recipe.recipeYield, 0.01, 100000, 1),
      yield_unit: safeDbText(recipe.recipeYieldUnit || recipe.servingUnit, 40) || null,
      yield_unit_custom: safeDbText(recipe.recipeYieldUnitCustom || recipe.servingUnitCustom, 40) || null,
      serving_amount: numberOrNull(recipe.recipeServingAmount ?? recipe.servingAmount),
      calories: safeDbNumber(recipe.calories, 0, 10000, 0),
      protein: safeDbNumber(recipe.protein, 0, 10000, 0),
      fat: safeDbNumber(recipe.fat, 0, 10000, 0),
      carbs: safeDbNumber(recipe.carbs, 0, 10000, 0),
      metadata: recipe
    }));

    for (const batch of chunks(rows, BATCH_SIZE)) {
      const saved = throwIfError(
        await getClient().from("recipes").upsert(batch, { onConflict: "user_id,legacy_id" }).select("id,legacy_id"),
        "No se pudieron guardar las recetas"
      ) || [];
      saved.forEach(row => recipeMap.set(String(row.legacy_id), row.id));
    }

    const changedRecipeIds = recipes
      .map(recipe => recipeMap.get(String(recipe.id)))
      .filter(Boolean);
    for (const batch of chunks(changedRecipeIds, BATCH_SIZE)) {
      throwIfError(
        await getClient().from("recipe_ingredients").delete().eq("user_id", userId).in("recipe_id", batch),
        "No se pudieron actualizar los ingredientes"
      );
    }

    const ingredientRows = [];
    recipes.forEach(recipe => {
      const recipeId = recipeMap.get(String(recipe.id));
      if (!recipeId) return;
      (recipe.ingredients || []).forEach((ingredient, position) => {
        const localFoodId = String(ingredient.foodId || ingredient.sourceId || "");
        ingredientRows.push({
          user_id: userId,
          recipe_id: recipeId,
          food_id: foodMap.get(localFoodId) || null,
          position,
          ingredient_name: safeDbText(ingredient.name, 120, "Ingrediente"),
          quantity: safeDbNumber(ingredient.amount, 0.01, 100000, 1),
          quantity_unit: safeDbText(ingredient.unit, 40) || null,
          calories: safeDbNumber(ingredient.calories, 0, 10000, 0),
          protein: safeDbNumber(ingredient.protein, 0, 10000, 0),
          fat: safeDbNumber(ingredient.fat, 0, 10000, 0),
          carbs: safeDbNumber(ingredient.carbs, 0, 10000, 0),
          metadata: ingredient
        });
      });
    });

    await insertChunks("recipe_ingredients", ingredientRows, "No se pudieron guardar los ingredientes");
    return recipeMap;
  }

  async function syncDiary(userId, entries, deletedIds = [], foodMap, recipeMap) {
    await deleteOwnedValues(
      "diary_entries",
      "user_id",
      userId,
      "legacy_id",
      deletedIds,
      "No se pudieron borrar las ingestas eliminadas"
    );

    const rows = entries.map(entry => {
      const sourceId = String(entry.sourceId || "");
      const metadata = { ...entry };
      delete metadata.__masaEntryDate;
      return {
        user_id: userId,
        legacy_id: String(entry.id || crypto.randomUUID()),
        entry_date: entry.__masaEntryDate,
        meal: safeMeal(entry.meal),
        name: safeDbText(entry.name, 120, "Registro"),
        kind: safeKind(entry.kind),
        serving_text: safeDbText(entry.serving, 120) || null,
        serving_amount: numberOrNull(entry.servingAmount),
        serving_unit: safeDbText(entry.servingUnit, 40) || null,
        serving_unit_custom: safeDbText(entry.servingUnitCustom, 40) || null,
        quantity: safeDbNumber(entry.quantity, 0.01, 100000, 1),
        quantity_unit: safeDbText(entry.quantityUnit, 40) || null,
        calories: safeDbNumber(entry.calories, 0, 10000, 0),
        protein: safeDbNumber(entry.protein, 0, 10000, 0),
        fat: safeDbNumber(entry.fat, 0, 10000, 0),
        carbs: safeDbNumber(entry.carbs, 0, 10000, 0),
        source_food_id: foodMap.get(sourceId) || null,
        source_recipe_id: recipeMap.get(sourceId) || null,
        metadata
      };
    });

    for (const batch of chunks(rows, BATCH_SIZE)) {
      throwIfError(
        await getClient().from("diary_entries").upsert(batch, { onConflict: "user_id,legacy_id" }),
        "No se pudieron guardar las ingestas"
      );
    }
  }

  async function insertChunks(table, rows, context) {
    for (const batch of chunks(rows, BATCH_SIZE)) {
      throwIfError(await getClient().from(checkedTable(table)).insert(batch), context);
    }
  }

  function chunks(values, size) {
    const result = [];
    for (let index = 0; index < values.length; index += size) {
      result.push(values.slice(index, index + size));
    }
    return result;
  }

  function plainObject(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  }

  function numberOrNull(value) {
    if (value === "" || value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function nullableNumber(value, fallback = "") {
    if (value === null || value === undefined || value === "") return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function nonNegative(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  }

  function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  }

  function isAuthenticated() {
    return Boolean(session?.user);
  }

  async function recoverOnlineSession() {
    if (!isOfflineSession()) return true;
    try {
      const result = await withTimeout(getClient().auth.getSession(), "La recuperación de la sesión online");
      if (result.error) throw errorWithContext(result.error, "auth", "Recuperación de sesión online");
      const nextSession = result.data?.session;
      if (!nextSession?.user) {
        activateOfflineSession(session?.user);
        hideLoadingGate({ showForms: false, hideGate: true });
        setSyncStatus("error", "Sesión local · sin sincronizar");
        return false;
      }
      acceptSession(nextSession);
      return true;
    } catch (error) {
      logRealError("auth", "No se pudo recuperar la sesión online", error);
      activateOfflineSession(session?.user);
      hideLoadingGate({ showForms: false, hideGate: true });
      setSyncStatus("error", "Sesión local · sin sincronizar");
      return false;
    }
  }

  async function resumeOnlineSync() {
    const sessionReady = await recoverOnlineSession();
    if (!sessionReady) return;
    if (!pendingState) pendingState = readPersistedPendingState();
    if (!pendingState) {
      setSyncStatus("saved", "Conectado");
      return;
    }

    lastSyncError = null;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      runPendingSync().catch(() => {});
    }, 100);
  }

  window.addEventListener("online", () => {
    resumeOnlineSync().catch(error => {
      logRealError("sync", "Falló la reanudación de la sincronización", error);
    });
  });

  window.addEventListener("storage", event => {
    if (!isAuthenticated() || pendingState || syncInFlight || !event.newValue) return;
    let expectedKey = "";
    try { expectedKey = cacheKey(); } catch (_) { return; }
    if (event.key !== expectedKey) return;
    try {
      const nextState = JSON.parse(event.newValue);
      cacheSyncedState(nextState);
      notifyCloudState(nextState, "storage");
    } catch (_) {}
  });

  window.addEventListener("offline", () => {
    if (!isAuthenticated()) return;
    const queued = pendingState || readPersistedPendingState();
    setSyncStatus("offline", queued ? "Sin conexión · cambios pendientes" : "Sin conexión · modo local");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && pendingState && navigator.onLine && !isOfflineSession()) {
      clearTimeout(syncTimer);
      syncTimer = null;
      runPendingSync().catch(() => {});
    }
  });

  window.MASA_CLOUD = Object.freeze({
    requireSession,
    refreshAccountSecurity,
    loadUserState,
    loadGlobalFoods,
    scheduleStateSync,
    replaceState,
    flush,
    cacheState,
    readCachedState,
    hasDurableWeights,
    isAuthenticated,
    hasPendingChanges: () => Boolean(pendingState || syncInFlight || readPersistedPendingState()),
    finishBoot,
    showFatalError,
    setSyncStatus,
    get user() { return session?.user || null; }
  });
})();
