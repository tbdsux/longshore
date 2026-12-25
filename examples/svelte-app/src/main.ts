import { mount } from "svelte";
import VideoPicker from "./VideoPicker.svelte";

mount(VideoPicker, { target: document.getElementById("app")!, props: { projectId: "demo" } });
