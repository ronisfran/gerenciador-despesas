export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método não permitido. Use POST." });
  }

  const clientId = process.env.PLUGGY_CLIENT_ID;
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return res.status(500).json({ error: "Credenciais da Pluggy não configuradas." });
  }

  try {
    const { userId } = req.body || {};

    const authResponse = await fetch("https://api.pluggy.ai/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, clientSecret }),
    });

    if (!authResponse.ok) {
      return res.status(502).json({ error: "Falha ao autenticar na Pluggy." });
    }

    const { apiKey } = await authResponse.json();

    const tokenResponse = await fetch("https://api.pluggy.ai/connect_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": apiKey,
      },
      body: JSON.stringify({
        options: {
          clientUserId: userId || undefined,
          webhookUrl: "https://gerenciador-despesas-ashen.vercel.app/api/openfinance/webhook",
        },
      }),
    });

    if (!tokenResponse.ok) {
      return res.status(502).json({ error: "Falha ao gerar connect token." });
    }

    const data = await tokenResponse.json();
    return res.status(200).json({ accessToken: data.accessToken });
  } catch (err) {
    console.error("Erro em /api/openfinance/token:", err);
    return res.status(500).json({ error: "Erro interno ao gerar token." });
  }
}
