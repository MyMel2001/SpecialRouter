require('dotenv').config();
const express = require('express');
const axios = require('axios');
const morgan = require('morgan');
const cors = require('cors');
const bodyParser = require('body-parser');

const app = express();
const PORT = process.env.PORT || 3000;
const VIRTUAL_MODEL_NAME = process.env.ROUTER_VIRTUAL_MODEL_NAME || 'specialrouter';

// Middleware
app.use(cors());
app.use(morgan('dev'));
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

// Helper to sanitize environment variables
function sanitize(val) {
    if (typeof val !== 'string') return val;
    return val.trim().replace(/^["']|["']$/g, '');
}

// Renders a message as plain text for the chooser. Image data is replaced with a
// marker (base64 would swamp the pre-flight call) and tool calls are summarized.
function describeMessage(message) {
    const { content, tool_calls } = message || {};
    const parts = [];

    if (typeof content === 'string') {
        parts.push(content);
    } else if (Array.isArray(content)) {
        content.forEach(part => {
            if (part?.type === 'text') parts.push(part.text);
            else if (part?.type === 'image_url') parts.push('[image]');
            else if (part?.type) parts.push(`[${part.type}]`);
        });
    }

    if (Array.isArray(tool_calls)) {
        tool_calls.forEach(call => parts.push(`[tool call: ${call?.function?.name}(${call?.function?.arguments || ''})]`));
    }

    return parts.join(' ');
}

function hasImages(messages) {
    return messages.some(m => Array.isArray(m?.content) && m.content.some(part => part?.type === 'image_url'));
}

function usesTools(body) {
    return (Array.isArray(body.tools) && body.tools.length > 0) ||
        body.messages.some(m => m?.role === 'tool' || (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0));
}

// Capabilities are assumed unless explicitly disabled with "false" in .env
function canHandle(config, needs) {
    const disabled = value => String(value).toLowerCase() === 'false';
    return !(needs.vision && disabled(config.supports_vision)) &&
        !(needs.tools && disabled(config.supports_tools));
}

// Error bodies of streaming requests arrive as streams and must be read first
async function readErrorBody(data) {
    if (!data || typeof data.pipe !== 'function') return data;

    const chunks = [];
    for await (const chunk of data) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    try {
        return JSON.parse(text);
    } catch {
        return { error: { message: text || 'Upstream error' } };
    }
}

// Helper to parse specialists from .env
function getSpecialists() {
    const specialists = {};
    const keys = Object.keys(process.env);
    
    keys.forEach(key => {
        if (key.startsWith('SPECIALIST_')) {
            const match = key.match(/^SPECIALIST_(\d+)_(\w+)$/);
            if (match) {
                const id = `SPECIALIST_${match[1]}`;
                const field = match[2].toLowerCase(); // topic, model_endpoint, model_name, model_api_key, supports_vision, supports_tools
                
                if (!specialists[id]) {
                    specialists[id] = { id };
                }
                specialists[id][field] = sanitize(process.env[key]);
            }
        }
    });
    
    const specialistArray = Object.values(specialists);
    const filtered = specialistArray.filter(s => s.topic && s.model_endpoint && s.model_name);
    
    if (specialistArray.length > 0 && filtered.length < specialistArray.length) {
        console.warn(`Warning: Some specialists were filtered out due to missing required fields (topic, model_endpoint, or model_name).`);
        specialistArray.forEach(s => {
            if (!s.topic || !s.model_endpoint || !s.model_name) {
                console.warn(` - Specialist ${s.id} is missing: ${[!s.topic && 'topic', !s.model_endpoint && 'model_endpoint', !s.model_name && 'model_name'].filter(Boolean).join(', ')}`);
            }
        });
    }

    return filtered;
}

// Router Endpoint
app.get('/health', (req, res) => res.send('OK'));

// Models Endpoint (OpenAI compatibility)
app.get('/v1/models', (req, res) => {
    res.json({
        object: 'list',
        data: [
            {
                id: VIRTUAL_MODEL_NAME,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: 'special-router'
            }
        ]
    });
});

app.post('/v1/chat/completions', async (req, res) => {
    const { model, messages, stream } = req.body;
    const authHeader = req.headers.authorization;

    // 1. Optional: Log model name (we accept any model name as requested)
    console.log(`Incoming request for model: ${model}`);

    // Validate messages
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({
            error: {
                message: "[] is too short - 'messages'",
                type: 'invalid_request_error',
                param: 'messages',
                code: null
            }
        });
    }

    // 2. Validate API Key (if configured)
    if (process.env.ROUTER_API_KEY) {
        const providedKey = authHeader ? authHeader.replace('Bearer ', '') : '';
        if (providedKey !== process.env.ROUTER_API_KEY) {
            return res.status(401).json({
                error: {
                    message: 'Invalid API key provided for the specialist router.',
                    type: 'invalid_request_error',
                    param: null,
                    code: 'invalid_api_key'
                }
            });
        }
    }

    // Only offer the chooser specialists able to handle images/tools in this request
    const needs = { vision: hasImages(messages), tools: usesTools(req.body) };
    const specialists = getSpecialists().filter(s => canHandle(s, needs));
    // 3. Activate Chooser Model (jev-compatible decider)
    let chosenSpecialistId = 'FALLBACK';
    try {
        // Use the latest user message as the primary query for the decider. During a
        // tool loop the last message is a tool result, so routing stays anchored to
        // what the user asked for while the tool activity remains in the context.
        let queryIndex = messages.map(m => m?.role).lastIndexOf('user');
        if (queryIndex === -1) queryIndex = messages.length - 1;
        const content = describeMessage(messages[queryIndex]);

        // Build the conversation history (chat logs) as context so the decider can
        // judge the CURRENT situation with full context, instead of routing based on
        // the isolated last message. Without context, short context-dependent
        // follow-ups (e.g. "continue", "why?") can cause the chooser to default to
        // the first specialist it sees rather than the model best for the situation.
        // Cap the history to keep the pre-flight call fast (see README performance note).
        //
        // IMPORTANT: the chooser endpoint is jev-compatible (NOT OpenAI), so an
        // OpenAI-style "context" (an array of {role, content} messages) does not work —
        // it ends up walking the messages one by one and over-weighting the FIRST
        // message in the convo. Pass the history as a single plain-text transcript
        // (the chat logs as context only). The current turn stays in "query".
        const CHOOSER_CONTEXT_MAX_MESSAGES = 20;
        const context = messages
            .filter((_, i) => i !== queryIndex)    // the current turn is "query"
            .slice(-CHOOSER_CONTEXT_MAX_MESSAGES)
            .map(m => `${m.role}: ${describeMessage(m)}`)
            .join('\n');

        // Build the criteria: each specialist ID mapped to its topic description
        const criteria = {};
        specialists.forEach(s => {
            criteria[s.id] = s.topic;
        });

        const chooserPayload = {
            model: sanitize(process.env.CHOOSER_MODEL_NAME),
            state: {
                query: content,
                context: context,
                task: 'Select the model best suited to respond to the current situation. Use the conversation history in "context" to understand what the latest query is really about.'
            },
            questions: {
                best_model: {
                    type: 'choice',
                    instructions: 'Which best describes the model that would be best for the current situation, considering the full conversation context?',
                    criteria: criteria
                }
            }
        };

        const chooserEndpoint = sanitize(process.env.CHOOSER_MODEL_ENDPOINT);
        const chooserApiKey = sanitize(process.env.CHOOSER_MODEL_API_KEY);

        const chooserResponse = await axios.post(chooserEndpoint, chooserPayload, {
            headers: {
                'Authorization': `Bearer ${chooserApiKey}`,
                'Content-Type': 'application/json'
            },
            timeout: 0
        });

        // Extract the chosen specialist ID from the decider's answers
        const answer = chooserResponse.data.answers && chooserResponse.data.answers.best_model;
        const rawChoice = answer ? answer.choice : '';

        console.log(`Chooser result: "${rawChoice}"`);

        if (!rawChoice) {
            console.warn('Chooser model failed to return a choice. Full response body:', JSON.stringify(chooserResponse.data));
        }

        // Validate choice
        if (specialists.some(s => s.id === rawChoice)) {
            chosenSpecialistId = rawChoice;
        } else if (rawChoice === 'FALLBACK') {
            chosenSpecialistId = 'FALLBACK';
        } else {
            console.warn(`Chooser model returned an unknown or empty ID: "${rawChoice}". Falling back.`);
            chosenSpecialistId = 'FALLBACK';
        }
    } catch (error) {
        console.error('Error calling chooser model:', error.message);
    }

    // 4. Get Specialist Config
    let selectedConfig;
    if (chosenSpecialistId === 'FALLBACK') {
        selectedConfig = {
            model_endpoint: sanitize(process.env.FALLBACK_MODEL_ENDPOINT),
            model_name: sanitize(process.env.FALLBACK_MODEL_NAME),
            model_api_key: sanitize(process.env.FALLBACK_MODEL_API_KEY),
            supports_vision: sanitize(process.env.FALLBACK_MODEL_SUPPORTS_VISION),
            supports_tools: sanitize(process.env.FALLBACK_MODEL_SUPPORTS_TOOLS)
        };
        // If the fallback cannot take this request, use the first capable specialist
        if (!canHandle(selectedConfig, needs) && specialists.length > 0) {
            selectedConfig = specialists[0];
            chosenSpecialistId = selectedConfig.id;
            console.warn(`Fallback cannot handle images/tools for this request; using ${chosenSpecialistId}`);
        }
    } else {
        selectedConfig = specialists.find(s => s.id === chosenSpecialistId);
    }

    // 5. Forward Request to Specialist
    try {
        const forwardPayload = {
            ...req.body,
            model: selectedConfig.model_name
        };

        if (!selectedConfig || !selectedConfig.model_endpoint) {
            const errorMsg = chosenSpecialistId === 'FALLBACK' 
                ? 'Fallback model is not configured (missing FALLBACK_MODEL_ENDPOINT)' 
                : `Specialist ${chosenSpecialistId} is missing model_endpoint`;
            throw new Error(errorMsg);
        }

        console.log(`Forwarding to ${chosenSpecialistId}: ${selectedConfig.model_endpoint} (Model: ${selectedConfig.model_name})`);

        const response = await axios({
            method: 'post',
            url: selectedConfig.model_endpoint,
            data: forwardPayload,
            headers: {
                'Authorization': `Bearer ${selectedConfig.model_api_key || ''}`,
                'Content-Type': 'application/json'
            },
            responseType: stream ? 'stream' : 'json',
            timeout: 0 
        });

        if (stream) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
            
            response.data.on('data', chunk => {
                res.write(chunk);
            });
            
            response.data.on('end', () => {
                res.end();
            });
            
            response.data.on('error', err => {
                console.error('Stream error:', err);
                res.end();
            });
        } else {
            res.json(response.data);
        }
    } catch (error) {
        const errorBody = error.response ? await readErrorBody(error.response.data) : null;
        console.error('Error forwarding to specialist:', errorBody || error.message);
        res.status(error.response ? error.response.status : 500).json(
            errorBody || { error: { message: 'Internal server error during forwarding' } }
        );
    }
});

const server = app.listen(PORT, () => {
    console.log(`AI Specialist Router running on port ${PORT}`);
    
    // Diagnostics
    const specialists = getSpecialists();
    console.log(`Detected ${specialists.length} valid specialists:`);
    specialists.forEach(s => console.log(` - ${s.id}: ${s.topic} (${s.model_name} at ${s.model_endpoint})`));
    
    const chooserEndpoint = sanitize(process.env.CHOOSER_MODEL_ENDPOINT);
    const fallbackEndpoint = sanitize(process.env.FALLBACK_MODEL_ENDPOINT);

    if (!chooserEndpoint) {
        console.error('CRITICAL: CHOOSER_MODEL_ENDPOINT is not defined!');
    }
    if (!fallbackEndpoint) {
        console.warn('Warning: FALLBACK_MODEL_ENDPOINT is not defined. Fallback will fail with "Invalid URL".');
    }
});

server.timeout = 0;
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
