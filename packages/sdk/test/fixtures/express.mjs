// Express changes `request.url` while a router works, and `request.method` in some middleware.
import { createServer } from 'node:http';

const { default: express } = await import(process.env.EXPRESS);
const app = express();
const [v1, auth] = [express.Router(), express.Router()];
auth.post('/login', express.json(), async (request, response) => {
  // A slow answer is recorded while the router still has the shorter address in place.
  await new Promise((resolve) => setTimeout(resolve, 150));
  response.json({ body: request.body, method: request.method, url: request.originalUrl });
});
v1.use('/auth', auth);
app.use('/v1', v1);
createServer(app).listen(0, '127.0.0.1', function () {
  console.log(`ready ${this.address().port}`);
});
