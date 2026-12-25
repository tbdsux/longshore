import { uploads } from "@/lib/uploads";

const handler = (req: Request) => uploads.handler(req);
export { handler as DELETE, handler as GET, handler as HEAD, handler as OPTIONS, handler as PATCH, handler as POST };
