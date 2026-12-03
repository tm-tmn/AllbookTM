/* ========================================
   AI SEARCH — คุยกับ openset-llm ที่รันอยู่บนเครื่องตัวเอง
   ----------------------------------------
   - เบราว์เซอร์เรียก http://127.0.0.1:8080/v1/chat/completions ตรง ๆ
     (API แบบเดียวกับ OpenAI) ข้อมูลไม่ผ่าน Vercel และไม่ออกนอกเครื่อง
   - ใช้ได้เฉพาะเครื่องที่เปิด openset-llm (./serve) ไว้เท่านั้น
   - เปลี่ยน URL ได้ที่ปุ่ม ⚙️ (เช่นถ้าใช้ Ollama: http://127.0.0.1:11434)
   - คำตอบใส่ด้วย textContent เสมอ จึงไม่มีความเสี่ยง XSS
======================================== */
(function () {
    const DEFAULT_URL = "http://127.0.0.1:8080";
    const STORAGE_KEY = "allbook.aiServerUrl";
    const MAX_HISTORY = 6; // จำบทสนทนาย้อนหลังกี่ข้อความ (กันข้อความยาวเกิน context)
    const SYSTEM_PROMPT =
        "คุณคือผู้ช่วย AI ของเว็บ ALLBOOK TM สำหรับทีม Service เครื่องมือแพทย์ " +
        "ตอบเป็นภาษาไทยที่กระชับ ชัดเจน ถ้าไม่แน่ใจให้บอกตรง ๆ ว่าไม่แน่ใจ อย่าเดาข้อมูล";

    let history = [];
    let controller = null;
    let modelName = null;
    let generation = 0; // เพิ่มทุกครั้งที่กดล้าง เพื่อไม่ให้คำตอบเก่าเข้าไปปนในบทสนทนาใหม่

    const el = (id) => document.getElementById(id);

    function getServerUrl() {
        try {
            return localStorage.getItem(STORAGE_KEY) || DEFAULT_URL;
        } catch (e) {
            return DEFAULT_URL;
        }
    }

    function setServerUrl(url) {
        try { localStorage.setItem(STORAGE_KEY, url); } catch (e) { /* ignore */ }
    }

    function normalizeUrl(url) {
        return String(url || "").trim().replace(/\/+$/, "").replace(/\/v1$/, "") || DEFAULT_URL;
    }

    function setStatus(state, text) {
        const status = el("aiStatus");
        status.classList.remove("online", "offline");
        if (state) status.classList.add(state);
        el("aiStatusText").textContent = text;
    }

    async function checkServer() {
        setStatus(null, "กำลังเชื่อมต่อ...");
        try {
            const res = await fetch(`${getServerUrl()}/v1/models`, {
                signal: AbortSignal.timeout(4000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            modelName = data && data.data && data.data[0] ? data.data[0].id : null;
            setStatus("online", "AI พร้อมใช้งาน");
            return true;
        } catch (e) {
            modelName = null;
            setStatus("offline", "ไม่พบ AI บนเครื่องนี้");
            return false;
        }
    }

    function addMessage(role, text) {
        const div = document.createElement("div");
        div.className = `ai-message ${role}`;
        div.textContent = text;
        el("aiConversation").appendChild(div);
        scrollToBottom();
        return div;
    }

    function scrollToBottom() {
        const box = el("aiConversation");
        box.scrollTop = box.scrollHeight;
    }

    // ตัดส่วน <think>...</think> ออก (เผื่อเปิดโหมด --think ไว้)
    function stripThinking(text) {
        return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").replace(/^\s+/, "");
    }

    function setBusy(busy) {
        const btn = el("aiSendButton");
        btn.textContent = busy ? "■ หยุด" : "ถาม AI";
        btn.classList.toggle("stop", busy);
        el("aiSearchInput").disabled = busy;
    }

    async function ask(question) {
        addMessage("user", question);
        const answerDiv = addMessage("assistant pending", "");
        setBusy(true);

        history.push({ role: "user", content: question });
        const messages = [{ role: "system", content: SYSTEM_PROMPT }, ...history.slice(-MAX_HISTORY)];

        const myGeneration = generation;
        controller = new AbortController();
        const started = performance.now();
        let raw = "";
        let tokens = 0;

        try {
            const body = { messages, stream: true, temperature: 0.4 };
            if (modelName) body.model = modelName;

            const res = await fetch(`${getServerUrl()}/v1/chat/completions`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับ HTTP ${res.status}`);

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                const lines = buffer.split("\n");
                buffer = lines.pop();
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    const payload = trimmed.slice(5).trim();
                    if (payload === "[DONE]") continue;
                    try {
                        const json = JSON.parse(payload);
                        const delta = json.choices && json.choices[0] && json.choices[0].delta;
                        if (delta && delta.content) {
                            raw += delta.content;
                            tokens++;
                            answerDiv.textContent = stripThinking(raw);
                            scrollToBottom();
                        }
                    } catch (e) { /* ข้ามบรรทัดที่ไม่ใช่ JSON */ }
                }
            }

            const answer = stripThinking(raw).trim() || "(AI ไม่ได้ตอบข้อความกลับมา)";
            answerDiv.textContent = answer;
            history.push({ role: "assistant", content: answer });
            addMeta(answerDiv, started, tokens, false);
        } catch (err) {
            if (err.name === "AbortError") {
                const partial = stripThinking(raw).trim();
                answerDiv.textContent = partial || "(หยุดแล้ว)";
                if (partial && myGeneration === generation) history.push({ role: "assistant", content: partial });
                addMeta(answerDiv, started, tokens, true);
            } else {
                history.pop(); // เอาคำถามที่ส่งไม่สำเร็จออก
                answerDiv.className = "ai-message error";
                answerDiv.textContent =
                    "เชื่อมต่อ AI ไม่ได้ (" + err.message + ")\n\n" +
                    "ตรวจสอบ:\n" +
                    "1. เปิด openset-llm แล้วหรือยัง (ใน WSL: ./serve --no-webui)\n" +
                    "2. URL ที่ปุ่ม ⚙️ ถูกต้องไหม (ตอนนี้: " + getServerUrl() + ")\n" +
                    "3. ถ้า Chrome ถามว่าให้เว็บนี้เข้าถึงอุปกรณ์ในเครือข่าย/เครื่องนี้ ให้กด อนุญาต";
                checkServer();
            }
        } finally {
            answerDiv.classList.remove("pending");
            controller = null;
            setBusy(false);
            el("aiSearchInput").focus();
        }
    }

    function addMeta(div, started, tokens, stopped) {
        const secs = (performance.now() - started) / 1000;
        const meta = document.createElement("span");
        meta.className = "ai-meta";
        const speed = tokens > 0 && secs > 0 ? ` · ~${(tokens / secs).toFixed(1)} token/วินาที` : "";
        meta.textContent = `${stopped ? "หยุดโดยผู้ใช้ · " : ""}${secs.toFixed(1)} วินาที${speed}`;
        div.appendChild(meta);
        scrollToBottom();
    }

    function init() {
        if (!el("aiSearchForm")) return;

        el("aiServerUrl").value = getServerUrl();

        el("aiSearchForm").addEventListener("submit", (e) => {
            e.preventDefault();
            if (controller) { controller.abort(); return; }
            const input = el("aiSearchInput");
            const q = input.value.trim();
            if (!q) return;
            input.value = "";
            ask(q);
        });

        el("aiSettingsToggle").addEventListener("click", () => {
            const panel = el("aiSettings");
            panel.hidden = !panel.hidden;
        });

        el("aiSettingsSave").addEventListener("click", () => {
            const url = normalizeUrl(el("aiServerUrl").value);
            el("aiServerUrl").value = url;
            setServerUrl(url);
            el("aiSettings").hidden = true;
            checkServer();
        });

        el("aiClearButton").addEventListener("click", () => {
            if (controller) controller.abort();
            generation++;
            history = [];
            el("aiConversation").innerHTML = "";
        });

        el("aiSearchInput").focus();
        checkServer();
    }

    document.addEventListener("DOMContentLoaded", init);
})();
