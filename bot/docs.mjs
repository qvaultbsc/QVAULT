// QVault guide, shown on the website's Docs page (the Telegram bot links to it).
// Claims stay plain and exact: quantum-resistant, hash-based, not audited yet.

export const DOCS = [
    {
        id: "what", title: "What QVault is",
        body: [
            "QVault is a <b>smart-contract wallet</b> on BNB Chain. Each vault is its own contract with its own address.",
            "",
            "Regular wallets such as MetaMask are accounts protected by an <b>ECDSA</b> private key. A large enough quantum computer could work that key out from your public key using Shor's algorithm.",
            "",
            "A vault has no ECDSA key. It moves funds only when it receives a valid <b>hash-based one-time signature (WOTS)</b>. Shor's algorithm doesn't break hash functions, which is why this kind of signature is called <b>quantum-resistant</b>. It belongs to the same family as the NIST-standardised SPHINCS+ and XMSS.",
        ],
    },
    {
        id: "create", title: "Creating and backing up a vault",
        body: [
            "In the App, <b>Create vault</b> generates 24 words and 1,024 one-time keys in your browser. Only the public part of the keys (a single 32-byte root) is sent to our server, which deploys your vault contract and pays the gas.",
            "",
            "Write the 24 words on paper. They rebuild every key and always point to the <b>same vault address</b>, so you can open the vault on any device with <b>Open with 24 words</b>.",
            "",
            "We never see the words, so we can't reset or recover them. Whoever has them controls the vault.",
        ],
    },
    {
        id: "move", title: "Receiving and sending",
        body: [
            "<b>Receiving:</b> send BNB, any BEP-20 token or NFTs to the vault address on <b>BNB Smart Chain</b>. Exchanges and wallets treat it like any other address. Don't send funds to the same address on another network.",
            "",
            "<b>Sending:</b> in the App, choose <b>Send</b>, pick BNB or a token, enter the recipient and amount, and type your 24 words. Your browser signs the transfer with the next one-time key and drops the words. Our relayer submits it and the vault repays the gas, about 0.00005 BNB.",
        ],
    },
    {
        id: "keys", title: "One-time keys",
        body: [
            "Each WOTS key can sign <b>only once</b>. A vault starts with <b>1,023 keys</b>, arranged in a Merkle tree whose root is stored in the contract.",
            "",
            "Every action uses the next key, and the App shows how many are left. Before they run out, the vault can switch to a fresh set of 1,023 in one signed step. Your address and 24 words stay the same.",
        ],
    },
    {
        id: "trade", title: "Trading in Telegram",
        body: [
            "One-tap trading needs a signer that is always online, so it runs in our Telegram bot. To use it, tap <b>Import vault</b> in the bot and send your 24 words.",
            "",
            "From then on the bot keeps your words, encrypted, and that vault is as safe as the bot's server. Send <b>/forget</b> to delete them at any time. If you can, keep your savings in one vault and trade from a separate, smaller one.",
            "",
            "The bot picks the route for each token: four.meme on the bonding curve, PancakeSwap after a four.meme migration, Flap for Flap tokens and PancakeSwap V2 for everything else. Every trade is quoted first and reverts if it would fill more than 15% below the quote.",
        ],
    },
    {
        id: "limits", title: "Fees and limits",
        body: [
            "<b>Fees:</b> only the gas of each action, repaid to the relayer, usually a few cents. There is no platform fee.",
            "",
            "<b>Audit:</b> the contracts aren't audited yet, so keep amounts small.",
            "",
            "<b>Scope:</b> BNB Chain itself still uses ECDSA. QVault protects who can move the funds in your vault, not the chain.",
        ],
    },
];

export const AFTER_CREATE = [
    "🎉 <b>Your vault is ready.</b>",
    "",
    "1️⃣ 📥 <b>Deposit</b> a little BNB to the vault address.",
    "2️⃣ Paste a token address here to buy or sell.",
    "",
    "<i>The guide on the website explains one-time keys and fees.</i>",
].join("\n");
