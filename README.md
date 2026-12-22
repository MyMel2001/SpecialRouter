# SpecialRouter

A high-performance Node.js/Express-based intelligent router for LLM requests. This system acts as an OpenAI-compatible gateway that dynamically routes incoming prompts to the most suitable "specialist" model based on the content of the request.

## How it Works

1.  **Incoming Request**: The router receives an OpenAI-compatible chat completion request (including multimodal/image data).
2.  **Specialist Selection**: A dedicated "Chooser" model (a jev-compatible decider endpoint) analyzes the current turn using the conversation history as context, and returns the best-matching specialist as a structured choice, comparing the query against each specialist's topic description.
3.  **Dynamic Routing**: The request is forwarded to the selected specialist model, or a fallback model if no match is found.
4.  **Streaming Support**: Full support for Server-Sent Events (SSE) streaming and large payloads.

## Features

- **OpenAI Compatible**: Seamlessly integrates with any frontend or tool that supports OpenAI endpoints.
- **Image Input**: Forwards images to the selected model unmodified. The chooser only sees an `[image]` marker, not the image data.
- **Tool Calling**: Forwards `tools`, `tool_choice`, `tool_calls` and tool results, streaming or not. During a tool loop, routing stays based on the latest user message.
- **Capability-Aware Routing**: Models can be marked as unable to handle images or tools, so they are not chosen for those requests.
- **Zero Timeouts**: Configured for long-running reasoning tasks and deep streams.
- **Dynamic Specialists**: Easily add or remove specialists via environment variables.

## Configuration

Copy the `.env.example` to `.env` and configure your models:

```bash
cp .env.example .env
```

### Key Configuration Variables:

- `ROUTER_VIRTUAL_MODEL_NAME`: The model name users should specify in their client (e.g., `specialist-router`).
- `CHOOSER_MODEL_...`: Configuration for the model that performs the routing logic.
- `SPECIALIST_{N}_...`: Define your specialists. Each needs a `TOPIC`, `MODEL_ENDPOINT`, `MODEL_NAME`, and `MODEL_API_KEY`.
- `FALLBACK_MODEL_...`: The "other" model used if the router cannot determine a specific specialist.
- `SPECIALIST_{N}_SUPPORTS_VISION` / `SPECIALIST_{N}_SUPPORTS_TOOLS`: Optional. Set to `false` to skip that specialist for requests containing images or using tools. `FALLBACK_MODEL_SUPPORTS_VISION` / `_TOOLS` work the same way; if the fallback is ruled out, the first capable specialist is used.

## Installation

```bash
npm install
npm start
```

## Usage

Point your AI client to:
`http://localhost:3000/v1`

**Model Name**: Use the `ROUTER_VIRTUAL_MODEL_NAME` you defined.
**API Key**: Use the `ROUTER_API_KEY` you defined (or leave empty if not set).

## Performance Note

The router performs a "pre-flight" call to the Chooser model, which is a **jev-compatible decider** endpoint (OpenAI-compatible, e.g. via an Ollama instance). It sends the current query along with the recent conversation history as `context` and the list of specialist topics as `criteria`, and reads the `best_model` choice from the structured response — no free-text parsing required. The context is capped to the most recent messages to keep the call fast. For optimal performance, use a fast/lightweight model jev-like model for the Chooser.
