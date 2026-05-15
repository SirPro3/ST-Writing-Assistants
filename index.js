import {
    eventSource,
    event_types,
    generateRaw,
    messageFormatting,
    saveSettingsDebounced,
} from '../../../../script.js';

import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
} from '../../../extensions.js';

import {
    Popup,
    POPUP_RESULT,
    POPUP_TYPE,
} from '../../../popup.js';

import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';

const MODULE_NAME = 'writingAssistant';
const LOG_PREFIX = '[WritingAssistant]';

const DEFAULT_PROMPT = `You are a writing assistant helping someone in a roleplay/creative writing chat.
Improve the user's message by:
- Fixing grammar, spelling, and punctuation errors
- Improving word choice and clarity
- Preserving the original meaning and tone exactly
- Keeping a similar message length (do not expand or summarize)

Return ONLY the improved message text. No explanations, no quotes, no commentary.`;

const DEFAULT_SETTINGS = {
    enabled: true,
    connectionProfile: 'current',
    prompt: DEFAULT_PROMPT,
};

function loadSettings() {
    extension_settings[MODULE_NAME] = Object.assign({}, DEFAULT_SETTINGS, extension_settings[MODULE_NAME]);
}

async function applyProfileByName(profileName) {
    const profileCmd = SlashCommandParser.commands?.['profile'];
    if (profileCmd && profileName) {
        await profileCmd.callback({ await: 'true', timeout: '3000' }, profileName);
    }
}

async function makeImprovementCall(userMessage) {
    const settings = extension_settings[MODULE_NAME];
    const systemPrompt = settings.prompt || DEFAULT_PROMPT;

    const selectedProfileId = settings.connectionProfile;

    const runGeneration = () => generateRaw({
        prompt: `Original message to improve:\n${userMessage}`,
        systemPrompt,
        instructOverride: true,
    });

    if (!selectedProfileId || selectedProfileId === 'current') {
        return await runGeneration();
    }

    const profiles = extension_settings.connectionManager?.profiles ?? [];
    const targetProfile = profiles.find(p => p.id === selectedProfileId);

    if (!targetProfile) {
        console.warn(`${LOG_PREFIX} Profile ID "${selectedProfileId}" not found – using current connection`);
        return await runGeneration();
    }

    const currentProfileId = extension_settings.connectionManager?.selectedProfile;
    const currentProfile = profiles.find(p => p.id === currentProfileId);

    try {
        await applyProfileByName(targetProfile.name);
        return await runGeneration();
    } finally {
        if (currentProfile) {
            try {
                await applyProfileByName(currentProfile.name);
            } catch (restoreErr) {
                console.warn(`${LOG_PREFIX} Could not restore original profile:`, restoreErr);
            }
        }
    }
}

async function showReviewPopup(originalText, improvedText) {
    const container = document.createElement('div');
    container.className = 'wa-popup';

    const originalSection = document.createElement('div');
    originalSection.className = 'wa-section';

    const originalLabel = document.createElement('label');
    originalLabel.className = 'wa-label';
    originalLabel.textContent = 'Original message:';

    const originalDisplay = document.createElement('div');
    originalDisplay.className = 'wa-original-text';
    originalDisplay.textContent = originalText;

    originalSection.append(originalLabel, originalDisplay);

    const improvedSection = document.createElement('div');
    improvedSection.className = 'wa-section';

    const improvedLabel = document.createElement('label');
    improvedLabel.className = 'wa-label';
    improvedLabel.textContent = 'Improved message (edit if needed):';

    const improvedTextarea = document.createElement('textarea');
    improvedTextarea.id = 'wa-improved-textarea';
    improvedTextarea.className = 'wa-improved-textarea text_pole';
    improvedTextarea.rows = 6;
    improvedTextarea.value = improvedText;

    improvedSection.append(improvedLabel, improvedTextarea);
    container.append(originalSection, improvedSection);

    const popup = new Popup(container, POPUP_TYPE.TEXT, null, {
        okButton: 'Send Improved',
        cancelButton: 'Keep Original',
        wide: true,
    });

    const result = await popup.show();

    if (result === POPUP_RESULT.AFFIRMATIVE) {
        return document.getElementById('wa-improved-textarea')?.value ?? improvedText;
    }

    return null;
}

/**
 * Generate interceptor registered via manifest.json.
 * Called by SillyTavern before each AI generation with the processed chat array.
 * Returning false lets generation proceed; returning true aborts it.
 *
 * @param {Array} chatArray  Processed chat messages (may be modified in-place)
 * @param {number} contextSize  Max context tokens
 * @param {Function} abort  Call to abort generation
 * @param {string} type  Generation type ('normal', 'quiet', 'continue', etc.)
 */
globalThis.WritingAssistant_interceptor = async function(chatArray, contextSize, abort, type) {
    if (type !== 'normal') return false;

    const settings = extension_settings[MODULE_NAME];
    if (!settings?.enabled) return false;

    // Find the last user message in the processed chat array
    let lastUserIdx = -1;
    for (let i = chatArray.length - 1; i >= 0; i--) {
        if (chatArray[i].is_user) {
            lastUserIdx = i;
            break;
        }
    }

    if (lastUserIdx === -1) return false;

    const originalText = chatArray[lastUserIdx].mes;
    if (!originalText?.trim()) return false;

    let toast = null;
    try {
        toast = toastr.info('Improving your message…', 'Writing Assistant', {
            timeOut: 0,
            extendedTimeOut: 0,
            closeButton: false,
        });

        const improvedText = await makeImprovementCall(originalText);

        toastr.clear(toast);
        toast = null;

        if (!improvedText || improvedText.trim() === originalText.trim()) {
            return false;
        }

        const editedText = await showReviewPopup(originalText, improvedText.trim());

        if (editedText !== null) {
            // Update the interceptor's chat array – affects what gets sent to the AI
            chatArray[lastUserIdx].mes = editedText;

            // Also update the persisted chat and the UI
            const ctx = getContext();
            let realChatIdx = -1;
            for (let i = ctx.chat.length - 1; i >= 0; i--) {
                if (ctx.chat[i].is_user) {
                    realChatIdx = i;
                    break;
                }
            }

            if (realChatIdx !== -1) {
                ctx.chat[realChatIdx].mes = editedText;

                // Re-render the message in the DOM with proper markdown formatting
                const messageEl = $(`#chat .mes[mesid="${realChatIdx}"]`);
                if (messageEl.length) {
                    const msg = ctx.chat[realChatIdx];
                    messageEl.find('.mes_text').html(
                        messageFormatting(editedText, msg.name, msg.is_system, msg.is_user, realChatIdx),
                    );
                }

                await ctx.saveChat();
            }
        }
    } catch (err) {
        console.error(`${LOG_PREFIX} Unexpected error:`, err);
        if (toast) {
            toastr.clear(toast);
        }
    }

    return false;
};

function populateProfileDropdown() {
    const profiles = extension_settings.connectionManager?.profiles ?? [];
    const currentValue = extension_settings[MODULE_NAME].connectionProfile ?? 'current';
    const select = $('#wa-profile-select');

    select.empty();
    select.append('<option value="current">Current connection</option>');
    profiles.forEach(p => {
        const option = document.createElement('option');
        option.value = p.id;
        option.textContent = p.name;
        select.append(option);
    });

    select.val(currentValue);
}

async function initSettings() {
    const settingsHtml = await renderExtensionTemplateAsync('third-party/writing-assistant', 'settings');
    $('#extensions_settings').append(settingsHtml);

    const settings = extension_settings[MODULE_NAME];

    $('#wa-enabled')
        .prop('checked', settings.enabled)
        .on('change', function () {
            extension_settings[MODULE_NAME].enabled = $(this).prop('checked');
            saveSettingsDebounced();
        });

    populateProfileDropdown();
    $('#wa-profile-select').on('change', function () {
        extension_settings[MODULE_NAME].connectionProfile = String($(this).val());
        saveSettingsDebounced();
    });

    $('#wa-prompt-textarea')
        .val(settings.prompt)
        .on('input', function () {
            extension_settings[MODULE_NAME].prompt = String($(this).val());
            saveSettingsDebounced();
        });

    $('#wa-reset-prompt').on('click', function () {
        extension_settings[MODULE_NAME].prompt = DEFAULT_PROMPT;
        $('#wa-prompt-textarea').val(DEFAULT_PROMPT);
        saveSettingsDebounced();
    });

    // Refresh the profile dropdown whenever the connection-manager changes its profile list
    eventSource.on(event_types.CONNECTION_PROFILE_CREATED, populateProfileDropdown);
    eventSource.on(event_types.CONNECTION_PROFILE_UPDATED, populateProfileDropdown);
    eventSource.on(event_types.CONNECTION_PROFILE_DELETED, () => {
        const profiles = extension_settings.connectionManager?.profiles ?? [];
        const selectedId = extension_settings[MODULE_NAME].connectionProfile;
        if (selectedId !== 'current' && !profiles.find(p => p.id === selectedId)) {
            extension_settings[MODULE_NAME].connectionProfile = 'current';
            saveSettingsDebounced();
        }
        populateProfileDropdown();
    });
}

jQuery(async () => {
    loadSettings();
    await initSettings();
    console.log(`${LOG_PREFIX} Loaded – writing assistance is ${extension_settings[MODULE_NAME].enabled ? 'enabled' : 'disabled'}`);
});
