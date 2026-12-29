---
agent:
  instructions: Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown.
  endpoint: https://hyperbolic.ai/docs/.well-known/search?q={query}
  method: GET
  documentation: https://developers.cloudflare.com/ai-search/how-to/search-for-agents/
---

> ## Documentation Index
> Fetch the complete documentation index at: https://hyperbolic.ai/docs/llms.txt
> Use this file to discover all available pages before exploring further.

# Inference overview

> Call open-source language models through Hyperbolic's OpenAI-compatible chat completions API, billed per token from your credit balance.

Hyperbolic Inference gives you API access to open-source language models without renting or managing GPUs. You send OpenAI-compatible chat completion requests, and you pay per token from your credit balance.

> [card] [Quick start](https://hyperbolic.ai/docs/inference/quickstart.md)
>
> Create a key and make your first request.

> [card] [Chat completions](https://hyperbolic.ai/docs/inference/text-apis.md)
>
> Parameters, streaming, and SDK examples.

> [card] [Use a coding agent](https://hyperbolic.ai/docs/inference/quickstart.md#pi)
>
> Run Hyperbolic models in Pi, from your terminal.

## What's available

| | |
| - | - |
| **Base URL** | `https://api.hyperbolic.ai/inference/v1` |
| **Endpoints** | `POST /chat/completions`, `GET /models` |
| **Request format** | OpenAI chat completions, with streaming |
| **Models** | Text and vision models. See [Available models](https://hyperbolic.ai/docs/inference/overview.md#available-models) |
| **Authentication** | An `sk_live_` API key, sent as a Bearer token. The examples in these docs read it from the `HYPERBOLIC_API_KEY` environment variable |
| **Billing** | Per million tokens, deducted from your credit balance |
| **Rate limit** | 600 requests per minute per account, shared by all of the account's API keys |
| **Time limit** | 600 seconds for every model. See [Time limits](https://hyperbolic.ai/docs/inference/text-apis.md#time-limits) |

> [!NOTE]
>
> Inference serves text models and vision language models (VLMs). VLMs accept images in chat completion requests. See [Image and video input](#image-and-video-input). Image generation, text-to-speech, and base completion models from the previous inference API aren't available.

## Who can use inference

To send inference requests, you need:

* **A funded account.** For personal inference, sign up and keep at least \$5 in your account. Select **Deposit** in the dashboard to add compute credits. For Organization inference, use an Organization API key or select the Organization in the dashboard. The Organization needs a positive shared balance. See [Billing and Payments](https://hyperbolic.ai/docs/general/billing-payments.md#fund-your-account).
* **An `sk_live_` API key.** Create one under **Settings > API Keys**. Keys issued in the older format aren't accepted. See [API keys](https://hyperbolic.ai/docs/general/account-management.md#api-keys).

## Available models

Pass one of these IDs in the `model` field. Prices are in USD per million tokens, as of October 21, 2026. To get the list through the API, see [List models](https://hyperbolic.ai/docs/inference/text-apis.md#list-models).

| Model ID | Input | Cached input | Output |
| - | - | - | - |
| `glm-5.3-flash` | \$0.15 | \$0.03 | \$0.50 |
| `glm-5.3` | \$1.40 | \$0.26 | \$4.40 |
| `kimi-k3` | \$3.00 | \$0.30 | \$15.00 |
| `minimax-m3` | \$0.30 | \$0.06 | \$1.20 |
| `deepseek-v4.1-flash` | \$0.30 | \$0.006 | \$1.20 |
| `deepseek-v4-flash-0731` | \$0.06 | \$0.015 | \$0.18 |
| `nemotron-3-ultra-550b-a55b` | \$0.50 | \$0.10 | \$2.20 |
| `step-5-preview` | \$1.00 | \$0.10 | \$2.70 |
| `mimo-v2.6-flash` | \$0.14 | \$0.0028 | \$0.28 |
| `hy4-preview` | \$0.834 | \$0.042 | \$2.501 |

### Image and video input

Five models are vision language models (VLMs). They accept images in a `user` message, through the API and in the Model Playground. For the request format, see [Image input](https://hyperbolic.ai/docs/inference/text-apis.md#image-input).

| Model ID | Images | Video |
| - | - | - |
| `glm-5.3-flash` | Base64 data URL only | No |
| `step-5-preview` | Base64 data URL or HTTPS URL | Experimental, API only |
| `minimax-m3` | Base64 data URL or HTTPS URL | Experimental, API only |
| `kimi-k3` | Base64 data URL or HTTPS URL | Experimental, API only |
| `mimo-v2.6-flash` | Base64 data URL or HTTPS URL | Experimental, API only |

Video input is experimental. It's available through the API only, and the Model Playground can't attach videos yet. To try it, [contact support](mailto:support@hyperbolic.ai). The other models accept text only.

### Context and output limits

Limits are in tokens, confirmed October 20–22, 2026. The context window covers your prompt and the generated output together.

| Model ID | Context window | Max output |
| - | - | - |
| `glm-5.3-flash` | 1,048,576 | 131,072 |
| `glm-5.3` | 1,048,576 | 943,718 |
| `kimi-k3` | 1,048,576 | 943,718 |
| `minimax-m3` | 524,288 | 512,000 |
| `deepseek-v4.1-flash` | 1,048,576 | 943,718 |
| `deepseek-v4-flash-0731` | 1,048,576 | 131,072 |
| `nemotron-3-ultra-550b-a55b` | 202,800 | 182,520 |
| `step-5-preview` | 1,000,000 | 64,000 |
| `mimo-v2.6-flash` | 1,048,576 | 131,072 |
| `hy4-preview` | 1,048,576 | 64,000 |

For `glm-5.3-flash`, a request whose prompt plus `max_tokens` doesn't fit in the context window returns `400`. The prompt isn't truncated.

Models and prices change over time. The [Models](https://app.hyperbolic.ai/models) page always shows the current list and prices. If you have custom pricing, the Models page shows your price.

## Models and pricing

The [Models](https://app.hyperbolic.ai/models) page in the dashboard lists every model you can call. Each model's page shows:

* The **model ID** to pass in the `model` field of your request.
* The **price** per million tokens.
* A **Model Playground** to try prompts in your browser.
* An **API** panel with ready-to-copy request code.

Models are grouped into **Text** and **VLM** categories. Use the toggle next to the search bar to switch between them, and look under **VLM** for the models that accept images. The playground's model picker lists the same groups. See [Image and video input](#image-and-video-input).

### How tokens are billed

Prices are per million tokens and may differ for each part of a request:

* **Input tokens**: the tokens in your prompt, including the system prompt and conversation history.
* **Cached input tokens**: input tokens served from the model's prompt cache. These are a subset of your input tokens, not an extra charge. When a model has a cached input price, they're billed at that lower rate. Otherwise they're billed at the input rate.
* **Output tokens**: the tokens the model generates.

You aren't charged for requests that return an error. The rate that applies is the one in force when Hyperbolic receives your request.

### Personal and Organization billing

* **Personal API keys** bill your personal balance.
* **Organization API keys** bill the Organization's shared balance. When the Organization's balance runs out, requests are denied until an admin adds funds. Organizations are billed standard platform prices. See [Organizations](https://hyperbolic.ai/docs/general/organizations.md#billing).

## Model Playground

Each model's page includes a playground for testing prompts before you write code. You can set a system prompt, temperature, top-p, and max tokens, and the responses stream into the chat. Playground requests use the same API and are billed the same way as API requests, to the personal account or Organization you're working in.

* **Reasoning models** show their thinking in a collapsed **Thinking** section above the answer. If a model uses up **Max Tokens** on thinking before it starts its answer, the playground tells you to raise **Max Tokens**.
* **Vision models** open in a vision playground with an attachment button, so you can send images with your message. The playground can't attach videos yet. See [Image and video input](#image-and-video-input).
* **Personal accounts with less than \$5** need to add credits before sending a message.
* **Organizations with no funds** see an **Add funds** prompt when you send a message.
* **Errors** show the message from the API followed by its code, for example `(insufficient_balance)`. See [Errors](https://hyperbolic.ai/docs/inference/errors.md).

## Moving from the previous inference API

If you used Hyperbolic's previous serverless inference API, update your integration:

| | Previous API | Current API |
| - | - | - |
| Base URL | Previous domain, now decommissioned | `https://api.hyperbolic.ai/inference/v1` |
| API keys | Older key format | `sk_live_` keys only |
| Account funding | Available without a minimum balance | Personal balance of at least \$5 or an Organization with a positive balance |
| Models | Text, image, audio, and vision | Text and vision models, with image input on vision models. See [Available models](#available-models) |

Requests to the previous base URL now return `404` with a message that the endpoint was decommissioned. Listing models there returns `401` instead, even with a valid `sk_live_` key, so a `401` from the previous base URL means the URL is wrong, not your key. Model IDs have also changed, so use an ID from [Available models](#available-models).

> [!TIP]
>
> Need dedicated capacity, custom pricing, or a model that isn't listed? [Contact sales](mailto:sales@hyperbolic.ai). To serve a model yourself, rent an [on-demand GPU](https://hyperbolic.ai/docs/on-demand/overview.md).

## Next steps

> [card] [Quick start](https://hyperbolic.ai/docs/inference/quickstart.md)
>
> Make your first request in a few minutes.

> [card] [Errors](https://hyperbolic.ai/docs/inference/errors.md)
>
> Error codes and how to fix them.


This documentation is built and hosted on [Mintlify](https://mintlify.com), a developer documentation platform.