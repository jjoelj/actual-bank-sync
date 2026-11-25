onMessage("GET_BILT_DATA", () => {
    // Captured off the page's own requests by bilt-token.js (MAIN world).
    const accessToken = document.documentElement.dataset.biltToken;
    if (!accessToken) throw new Error("No access token yet");
    const cardLink = document.querySelector('a[href*="cardId="]');
    if (!cardLink) throw new Error("Card ID link not found");
    const cardId = new URL(cardLink.href, location.origin).searchParams.get("cardId");
    if (!cardId) throw new Error("cardId not in link");
    return { accessToken, cardId };
});

onMessage("FETCH_BILT_BALANCE", async ({ cardId, accessToken }) => {
    const attemptFetch = async (attemptsLeft) => {
        const res = await fetch(`/backend/bilt-card/cards/${cardId}/account/summary`, {
            headers: {
                accept: "application/json, text/plain, */*",
                authorization: `Bearer ${document.documentElement.dataset.biltToken || accessToken}`,
            },
            credentials: "include",
        });
        if (!res.ok) {
            if (attemptsLeft <= 1) throw new Error(`Bilt balance failed: ${res.status}`);
            await new Promise(r => setTimeout(r, 2000));
            return attemptFetch(attemptsLeft - 1);
        }
        return res.json();
    };
    const json = await attemptFetch(3);
    const amount = json?.currentBalance?.amount;
    if (amount == null) throw new Error("currentBalance.amount not found");
    return { balance: Math.round(amount * 100) };
});

onMessage("FETCH_BILT_TRANSACTIONS", async ({ cardId, startDate, endDate, accessToken }) => {
    const pageSize = 50;
    const maxPages = 100;
    const all = [];

    const attemptFetch = async (body, attemptsLeft) => {
        const res = await fetch(`/backend/activities/bilt-card/${cardId}`, {
            method: "POST",
            headers: {
                accept: "application/json, text/plain, */*",
                "content-type": "application/json",
                // Re-read each time: the page refreshes its 15-minute token.
                authorization: `Bearer ${document.documentElement.dataset.biltToken || accessToken}`,
            },
            credentials: "include",
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            if (attemptsLeft <= 1) throw new Error(`Bilt transactions failed: ${res.status}`);
            await new Promise(r => setTimeout(r, 2000));
            return attemptFetch(body, attemptsLeft - 1);
        }
        return res.json();
    };

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const json = await attemptFetch({
            startDate: `${startDate}T00:00:00Z`, endDate: `${endDate}T23:59:59Z`, pageIndex, pageSize,
        }, 3);
        const settled = json.transactions?.settled || [];
        const pending = json.transactions?.pending || [];
        all.push(...settled);
        if (settled.length + pending.length < pageSize) break;
    }

    return { transactions: all };
});
