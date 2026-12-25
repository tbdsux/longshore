import { render } from "@solidjs/web";
import { VideoPicker } from "./video-picker";

render(() => <VideoPicker projectId="demo" />, document.getElementById("app")!);
