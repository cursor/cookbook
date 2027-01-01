import { probePaymentRequirements } from "./x402.js";

const requirements = await probePaymentRequirements();
console.log(JSON.stringify(requirements, null, 2));
