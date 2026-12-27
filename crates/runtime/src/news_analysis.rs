//! News AI 评分 LLM 适配器（复用现有 `AiSettings` 与 OpenAI-Compatible Provider）。
//!
//! 每次都从 `settings_loader` 读取最新 `settings.json`（不缓存启动快照），
//! 经 `personal_ai::build_provider` 复用现有配置读取/调用路径；密钥绝不打印。

use async_trait::async_trait;
use devtoolbox_application::news::analysis::NewsAnalysisLlmPort;
use devtoolbox_core::personal_ai::{ChatMessage, ChatRequest};

use crate::history_enrichment::SettingsLoader;

pub struct NewsLlmAdapter {
    client: reqwest::Client,
    settings: SettingsLoader,
}

impl NewsLlmAdapter {
    #[must_use]
    pub fn new(client: reqwest::Client, settings: SettingsLoader) -> Self {
        Self { client, settings }
    }
}

#[async_trait]
impl NewsAnalysisLlmPort for NewsLlmAdapter {
    fn configured(&self) -> bool {
        match (self.settings)() {
            Ok(settings) => settings.ai.is_configured(),
            Err(_) => false,
        }
    }

    fn model_label(&self) -> Option<String> {
        (self.settings)()
            .ok()
            .and_then(|settings| settings.ai.model)
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
    }

    async fn complete(&self, system_prompt: &str, user_prompt: &str) -> Result<String, String> {
        let settings = (self.settings)()?;
        if !settings.ai.is_configured() {
            return Err("AI provider 未配置：请在设置 → AI 中填写 base_url 与 model".to_string());
        }
        let provider = crate::personal_ai::build_provider(self.client.clone(), &settings.ai);
        let response = provider
            .chat(ChatRequest {
                messages: vec![
                    ChatMessage::system(system_prompt),
                    ChatMessage::user(user_prompt),
                ],
                session_id: None,
                tools: Vec::new(),
                temperature: Some(0.2),
                max_tokens: None,
            })
            .await
            .map_err(|error| error.message)?;
        response
            .content
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| "AI 返回空内容".to_string())
    }
}
