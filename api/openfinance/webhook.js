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
  if (!rawDate) {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    return { dateStr: `${yyyy}-${mm}-${dd}`, monthStr: `${yyyy}-${mm}` };
  }

  const str = String(rawDate).trim();
  const isoDayMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDayMatch) {
    const [, yyyy, mm, dd] = isoDayMatch;
    return { dateStr: `${yyyy}-${mm}-${dd}`, monthStr: `${yyyy}-${mm}` };
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const yyyy = parsed.getUTCFullYear();
    const mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getUTCDate()).padStart(2, "0");
    return { dateStr: `${yyyy}-${mm}-${dd}`, monthStr: `${yyyy}-${mm}` };
  }

  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return { dateStr: `${yyyy}-${mm}-${dd}`, monthStr: `${yyyy}-${mm}` };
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

  while (guard < 20) {
    guard += 1;

    const params = new URLSearchParams({
      accountId: String(accountId),
      pageSize: "500",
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
  const type =
    rawAmount < 0 || String(tx.type || "").toUpperCase() === "DEBIT"
      ? "expense"
      : "income";

  const description =
    tx.description ||
    tx.descriptionRaw ||
    tx.merchant?.name ||
    "Lançamento Open Finance";

  const accountLabel = account.name || account.subtype || account.type || "Conta";

  return {
    id: `pluggy_${tx.id}`,
    externalId: tx.id,
    accountId: account.id,
    accountName: accountLabel,
    accountType: account.type || null,
    accountSubtype: account.subtype || null,
    description,
    amount: Math.abs(rawAmount),
    type,
    date: dateStr,
    month: monthStr,
    source: "open_finance",
    status: tx.status || "POSTED",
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
