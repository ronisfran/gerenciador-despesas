// api/openfinance/webhook.js
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

function getDb() {
  if (getApps().length === 0) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON ausente.");
    const serviceAccount = JSON.parse(raw);
    initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id || "gerenciador-despesas-3f619",
    });
  }
  return getFirestore();
}

async function getPluggyApiKey() {
  const res = await fetch("https://api.pluggy.ai/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: process.env.PLUGGY_CLIENT_ID,
      clientSecret: process.env.PLUGGY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error("Falha ao obter apiKey da Pluggy.");
  const json = await res.json();
  return json.apiKey;
}

function mapPluggyTx(tx, fallbackCategory) {
  const rawDate = tx.date ? new Date(tx.date) : new Date();
  const day = String(rawDate.getUTCDate()).padStart(2, "0");
  const monthNum = String(rawDate.getUTCMonth() + 1).padStart(2, "0");
  const year = rawDate.getUTCFullYear();

  // Pluggy costuma enviar valor negativo para saída/compra e positivo para entrada
  const numericAmount = Number(tx.amount) || 0;
  const amount = tx.type === "DEBIT" ? -Math.abs(numericAmount) : numericAmount;

  return {
    id: Date.now() + Math.floor(Math.random() * 100000),
    externalTxId: String(tx.id),
    desc: tx.description || tx.merchant?.name || "Lançamento Bancário",
    amount,
    category: fallbackCategory,
    date: `${day}/${monthNum}/${year}`,
    month: `${year}-${monthNum}`,
    status: "paid",
    isScheduled: false,
    source: "open_finance",
    location: null,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método não permitido. Use POST." });
  }

  try {
    const body = req.body || {};
    const event = body.event || "";
    const itemId = body.itemId || body.data?.itemId || null;

    console.log("Webhook Open Finance recebido:", { event, itemId });

    if (!itemId) {
      return res.status(200).json({ ok: true, ignored: "sem itemId" });
    }

    const db = getDb();
    const snap = await db.collection("users").where("openFinance.itemId", "==", itemId).get();

    if (snap.empty) {
      return res.status(200).json({ ok: true, ignored: "itemId não vinculado" });
    }

    const apiKey = await getPluggyApiKey();
    const accountsRes = await fetch(`https://api.pluggy.ai/accounts?itemId=${encodeURIComponent(itemId)}`, {
      headers: { "X-API-KEY": apiKey },
    });
    const accountsJson = accountsRes.ok ? await accountsRes.json() : { results: [] };
    const accounts = accountsJson.results || [];

    const importedTxs = [];
    for (const acc of accounts) {
      const txRes = await fetch(`https://api.pluggy.ai/transactions?accountId=${encodeURIComponent(acc.id)}`, {
        headers: { "X-API-KEY": apiKey },
      });
      if (txRes.ok) {
        const txJson = await txRes.json();
        for (const tx of txJson.results || []) {
          importedTxs.push(tx);
        }
      }
    }

    for (const userDoc of snap.docs) {
      const userData = userDoc.data() || {};
      if (userData.openFinance?.enabled !== true) continue;

      const existingTxs = Array.isArray(userData.transactions) ? userData.transactions : [];
      const existingIds = new Set(existingTxs.map((t) => t.externalTxId).filter(Boolean));
      const fallbackCat = Array.isArray(userData.customCategories) && userData.customCategories[0]
        ? userData.customCategories[0]
        : "Sem categoria";

      const newItems = importedTxs
        .filter((tx) => tx && tx.id && !existingIds.has(String(tx.id)))
        .map((tx) => mapPluggyTx(tx, fallbackCat));

      if (newItems.length > 0) {
        await userDoc.ref.set(
          {
            transactions: [...newItems, ...existingTxs],
            openFinance: {
              ...userData.openFinance,
              lastSync: new Date().toISOString(),
            },
          },
          { merge: true }
        );
      }
    }

    return res.status(200).json({ ok: true, importedCount: importedTxs.length });
  } catch (err) {
    console.error("Erro em /api/openfinance/webhook:", err);
    return res.status(500).json({ error: "Erro ao processar webhook do Open Finance." });
  }
}
