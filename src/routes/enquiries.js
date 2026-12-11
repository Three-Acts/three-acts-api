import {buildHandler} from "../services/enquiry/handler.js";
import {createSender} from "../services/enquiry/resend.js";
import {createCloudflareSender} from "../services/enquiry/cloudflare.js";
const {CLOUDFLARE_EMAIL_ACCOUNT_ID:accountId,CLOUDFLARE_EMAIL_API_TOKEN:apiToken,RESEND_API_KEY:apiKey,ENQUIRY_FROM_EMAIL:from,ENQUIRY_TO_EMAIL:to}=process.env;
const send=accountId||apiToken?createCloudflareSender({accountId,apiToken,from,to}):createSender({apiKey,from,to});
export default buildHandler(send);

