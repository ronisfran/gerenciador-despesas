import admin from "firebase-admin";

const PLUGGY_BASE_URL = "https://api.pluggy.ai";

function getDb() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON não configurada na Vercel.");
    }
    const serviceAccount = JSON.parse(raw);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  }
  return admin.firestore();
}

function parsePluggyDate(rawDate) {
  let yyyy;
  let mm;
  let dd;

  if (!rawDate) {
    const now = new Date();
    yyyy = now.getFullYear();
    mm = String(now.getMonth() + 1).padStart(2, "0");
    dd = String(now.getDate()).padStart(2, "0");
  } else {
    const str = String(rawDate).trim();
    const isoDayMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoDayMatch) {
      [, yyyy, mm, dd] = isoDayMatch;
    } else {
      const parsed = new Date(str);
      if (!Number.isNaN(parsed.getTime())) {
        yyyy = parsed.getUTCFullYear();
        mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
        dd = String(parsed.getUTCDate()).padStart(2, "0");
      } else {
        const now = new Date();
        yyyy = now.getFullYear();
        mm = String(now.getMonth() + 1).padStart(2, "0");
        dd = String(now.getDate()).padStart(2, "0");
      }
    }
  }

  return {
    dateStr: `${dd}/${mm}/${yyyy}`,
    monthStr: `${yyyy}-${mm}`,
  };
}

function numericIdFromString(input) {
  const str = String(input || "");
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) % 9000000000000;
  }
  return 1000000000000 + hash;
}

async function getPluggyApiKey() {
  const clientId = process.env.PLUGGY_CLIENT_ID;
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("PLUGGY_CLIENT_ID ou PLUGGY_CLIENT_SECRET não configurados.");
  }

  const response = await fetch(`${PLUGGY_BASE_URL}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, clientSecret }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Falha na autenticação Pluggy (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return data.apiKey;
}

async function fetchPluggyAccounts(apiKey, itemId) {
  const url = `${PLUGGY_BASE_URL}/accounts?itemId=${encodeURIComponent(itemId)}`;
  const response = await fetch(url, {
    headers: { "X-API-KEY": apiKey },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Falha ao buscar contas (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return Array.isArray(data.results) ? data.results : Array.isArray(data) ? data : [];
}

async function fetchPluggyTransactions(apiKey, accountId) {
  const allTransactions = [];
  let pageToken = null;
  let guard = 0;

  while (guard < 1) {
    guard += 1;

    const params = new URLSearchParams({
      accountId: String(accountId),
    });

    if (pageToken) {
      params.set("nextPage", pageToken);
    }

    const url = `${PLUGGY_BASE_URL}/v2/transactions?${params.toString()}`;
    const response = await fetch(url, {
      headers: { "X-API-KEY": apiKey },
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Falha ao buscar transações da conta ${accountId} (${response.status}): ${errText}`
      );
    }

    const data = await response.json();
    const batch = Array.isArray(data.results)
      ? data.results
      : Array.isArray(data.transactions)
      ? data.transactions
      : Array.isArray(data)
      ? data
      : [];

    allTransactions.push(...batch);

    pageToken =
      data.nextPage ||
      data.nextCursor ||
      data.pagination?.nextPage ||
      data.pagination?.nextCursor ||
      null;

    if (!pageToken || batch.length === 0) {
      break;
    }
  }

  return allTransactions;
}

function mapPluggyTransaction(tx, account) {
  const { dateStr, monthStr } = parsePluggyDate(
    tx.date || tx.competencyDate || tx.createdAt
  );

  const rawAmount = Number(tx.amount ?? 0);
  const kind = String(tx.type || tx.operationType || "").trim().toUpperCase();
  const isExpense = kind === "DEBIT" || kind === "EXPENSE" || rawAmount < 0;
  const signedAmount = isExpense ? -Math.abs(rawAmount) : Math.abs(rawAmount);

  const description =
    tx.description ||
    tx.descriptionRaw ||
    tx.merchant?.name ||
    "Lançamento Open Finance";

  const accountLabel = account.name || account.subtype || account.type || "Conta";

  return {
    id: numericIdFromString(tx.id),
    externalId: String(tx.id),
    accountId: account.id,
    accountName: accountLabel,
    desc: description,
    amount: signedAmount,
    type: isExpense ? "expense" : "income",
    category: "Outros",
    date: dateStr,
    month: monthStr,
    status: "paid",
    isScheduled: false,
    danfeUrl: null,
    location: null,
    source: "open_finance",
    updatedAt: new Date().toISOString(),
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  try {
    const payload = req.method === "GET" ? req.query : (req.body || {});
    const event =
      payload.event ||
      (req.method === "GET" ? "manual/get-sync" : "unknown");
    const rawItemId =
      payload.itemId ||
      payload.item?.id ||
      payload.data?.itemId ||
      null;
    const itemId = rawItemId ? String(rawItemId).trim().replace(/\.+$/, "") : null;

    if (!itemId) {
      return res.status(200).json({
        ok: true,
        ignored: true,
        reason: "sem itemId",
        event,
      });
    }

    const db = getDb();
    const snapshot = await db
      .collection("users")
      .where("openFinance.itemId", "==", itemId)
      .get();

    if (snapshot.empty) {
      return res.status(200).json({
        ok: true,
        ignored: true,
        reason: "itemId não vinculado",
        itemId,
        event,
      });
    }

    if (payload.action === "clean") {
      for (const userDoc of snapshot.docs) {
        const userData = userDoc.data() || {};
        const existing = Array.isArray(userData.transactions) ? userData.transactions : [];
        const manualOnly = existing.filter((t) => t && t.source !== "open_finance");
        await userDoc.ref.update({ transactions: manualOnly });
      }
      return res.status(200).json({
        ok: true,
        action: "clean",
        message: "Transações do Open Finance removidas; lançamentos manuais preservados.",
      });
    }

    let apiKey = null;
    let totalImported = 0;
    const processedUsers = [];

    for (const userDoc of snapshot.docs) {
      const userData = userDoc.data() || {};
      const openFinanceConfig = userData.openFinance || {};

      if (openFinanceConfig.enabled !== true) {
        processedUsers.push({
          uid: userDoc.id,
          skipped: true,
          reason: "openFinance.enabled diferente de true",
        });
        continue;
      }

      if (!apiKey) {
        apiKey = await getPluggyApiKey();
      }

      const accounts = await fetchPluggyAccounts(apiKey, itemId);
      const importedItems = [];

      for (const acc of accounts) {
        const transactions = await fetchPluggyTransactions(apiKey, acc.id);
        for (const tx of transactions) {
          if (!tx || !tx.id) continue;
          const mapped = mapPluggyTransaction(tx, acc);
          importedItems.push(mapped);
        }
      }

      const existingTransactions = Array.isArray(userData.transactions)
        ? userData.transactions
        : [];

      const byId = new Map();
      for (const existing of existingTransactions) {
        if (existing && existing.id) {
          byId.set(existing.id, existing);
        }
      }

      let userImportedCount = 0;
      for (const item of importedItems) {
        if (!byId.has(item.id)) {
          userImportedCount += 1;
        }
        byId.set(item.id, {
          ...(byId.get(item.id) || {}),
          ...item,
        });
      }

      const mergedTransactions = Array.from(byId.values());

      await userDoc.ref.set(
        {
          transactions: mergedTransactions,
          "openFinance.lastSyncAt": new Date().toISOString(),
          "openFinance.lastEvent": event,
        },
        { merge: true }
      );

      totalImported += userImportedCount;
      processedUsers.push({
        uid: userDoc.id,
        accountsCount: accounts.length,
        fetchedCount: importedItems.length,
        importedCount: userImportedCount,
      });
    }

    return res.status(200).json({
      ok: true,
      event,
      itemId,
      importedCount: totalImported,
      users: processedUsers,
    });
  } catch (error) {
    console.error("Erro em /api/openfinance/webhook:", error);
    return res.status(500).json({
      ok: false,
      error: error.message || "Erro interno no webhook do Open Finance",
    });
  }
}
