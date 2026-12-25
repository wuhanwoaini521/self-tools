//! News 评分 rubric（5 分类各一份可编辑 Markdown 文本）。
//!
//! 存放位置：`<data_dir>/news/rubrics/<category>.md`
//! （general / tech / finance / world / china）。
//!
//! 首次使用时若文件不存在则写入默认内容；之后每次评分都从文件读取，
//! 因此用户直接编辑 Markdown 即可改评分规则，**无需改代码或重启**。
//! 文件读取/写入失败时退回默认文本（分析仍可运行，不阻塞抓取/阅读）。

use std::path::{Path, PathBuf};

use devtoolbox_core::news::NewsCategory;

/// 默认 rubric 文本（首次生成 markdown 文件时写入）。
#[must_use]
pub fn default_rubric(category: NewsCategory) -> &'static str {
    match category {
        NewsCategory::General => GENERAL_RUBRIC,
        NewsCategory::Tech => TECH_RUBRIC,
        NewsCategory::Finance => FINANCE_RUBRIC,
        NewsCategory::World => WORLD_RUBRIC,
        NewsCategory::China => CHINA_RUBRIC,
    }
}

const GENERAL_RUBRIC: &str = r#"# 综合新闻评分标准（0-10）

判断这条新闻对「今天值得知道什么」的综合信息价值。

- 9-10：重大突发、全国/全球性影响，事实清晰、来源权威，值得立即知道。
- 7-8：重要政策、社会事件或行业变化，影响面广，信息增量明显。
- 5-6：有参考价值的常规要闻，事实完整但影响面有限。
- 3-4：例行通报、局部事件或信息量较少的消息。
- 0-2：标题党、软文公关、重复旧闻或几乎没有有效信息。

评分时优先看：影响范围、时效性、信息增量、来源可信度。
不要因为文风煽情加分；同一事件优先给信息更完整、来源更权威的一条更高分。
"#;

const TECH_RUBRIC: &str = r#"# 科技 / AI 新闻评分标准（0-10）

判断这条科技新闻对技术从业者与关注 AI 的读者的价值。

- 9-10：重大技术突破、关键产品/模型发布、影响整个行业的标准或安全事件。
- 7-8：重要版本发布、有实质数据或架构细节的工程/产品进展、主流公司战略变化。
- 5-6：有参考价值的新工具、行业动态、研究摘要。
- 3-4：常规更新、融资简讯、发布会预告或营销色彩较重的消息。
- 0-2：标题党、跑分营销、无来源传闻、纯导购或招聘广告。

优先看：技术实质、可验证细节、对开发者/行业的实际影响。
避免只因公司名气或热词（AI、Agent 等）加分。
"#;

const FINANCE_RUBRIC: &str = r#"# 财经 / 市场新闻评分标准（0-10）

判断这条财经新闻对理解市场与个人决策的价值。

- 9-10：重大宏观政策、系统性金融风险、影响广泛市场的事件。
- 7-8：重要经济数据、央行/监管动作、大型企业或行业重大变化。
- 5-6：常规市场复盘、公司财报要点、有信息量的行业观察。
- 3-4：例行公告、小幅波动、券商观点转述。
- 0-2：荐股软文、标题党、无来源传闻或早已消化的旧消息。

优先看：数据与事实、影响范围、时效性、是否含有可据以判断的增量信息。
区分「事实」与「观点/预测」，不要把情绪性涨跌描述当作高价值信息。
"#;

const WORLD_RUBRIC: &str = r#"# 国际 / 外交新闻评分标准（0-10）

判断这条国际新闻对理解全球局势的价值。

- 9-10：重大冲突/和平协议、大国关系转折、全球性危机或重要国际组织决议。
- 7-8：重要外交访问、选举结果、影响多国的政策或地区重大事件。
- 5-6：常规国际动态、双边会谈、有背景价值的地区新闻。
- 3-4：礼节性会晤、例行表态或信息量有限的国际简讯。
- 0-2：标题党、单方宣传稿、无来源传言或重复旧闻。

优先看：事件影响范围、事实可核实性、多方来源平衡、与既有局势的关联。
不要因立场或情绪化措辞加分；优先给信息完整、来源可靠的报道更高分。
"#;

const CHINA_RUBRIC: &str = r#"# 中国 / 国内时政新闻评分标准（0-10）

判断这条国内新闻对理解公共政策与社会变化的参考价值。

- 9-10：影响全国的重要政策、法律法规、重大公共事件或改革部署。
- 7-8：部委/地方重要政策、有实质内容的统计数据、影响面较广的民生变化。
- 5-6：常规政务发布、地方动态、有背景价值的行业/社会新闻。
- 3-4：例行会议通报、活动报道或信息量有限的地方简讯。
- 0-2：纯通稿套话、标题党、无来源消息或重复旧闻。

优先看：政策/事实的实质内容、影响范围、可核实性、时效性。
对仅含口号或会议流程的稿件保持低分；有具体措施、数字或明确变化才给高分。
"#;

/// Rubric 文件存储（首次使用时生成默认 Markdown）。
#[derive(Clone, Debug)]
pub struct NewsRubricStore {
    dir: PathBuf,
}

impl NewsRubricStore {
    #[must_use]
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 某分类 rubric 的文件路径（`<dir>/<category.id()>.md`）。
    #[must_use]
    pub fn path_for(&self, category: NewsCategory) -> PathBuf {
        self.dir.join(format!("{}.md", category.id()))
    }

    /// 确保 5 个分类的默认 rubric 文件存在；已存在的文件不覆盖（用户可编辑）。
    pub fn ensure_defaults(&self) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|error| format!("create rubric dir {}: {error}", self.dir.display()))?;
        for category in NewsCategory::ALL {
            let path = self.path_for(category);
            if path.exists() {
                continue;
            }
            std::fs::write(&path, default_rubric(category))
                .map_err(|error| format!("write rubric {}: {error}", path.display()))?;
        }
        Ok(())
    }

    /// 读取分类 rubric；文件不存在时生成默认文件并返回默认文本。
    ///
    /// 读写失败退回内置默认文本：评分功能可用性优先于 rubric 文件故障。
    #[must_use]
    pub fn load_or_default(&self, category: NewsCategory) -> String {
        let path = self.path_for(category);
        match std::fs::read_to_string(&path) {
            Ok(text) if !text.trim().is_empty() => text,
            Ok(_) => default_rubric(category).to_string(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&path, default_rubric(category));
                default_rubric(category).to_string()
            }
            Err(_) => default_rubric(category).to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_rubrics_cover_all_five_categories_and_are_editable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = NewsRubricStore::new(dir.path().join("news/rubrics"));
        store.ensure_defaults().expect("ensure defaults");
        for category in NewsCategory::ALL {
            let path = store.path_for(category);
            assert!(path.exists(), "rubric 文件应生成：{}", path.display());
            let content = store.load_or_default(category);
            assert!(!content.trim().is_empty());
            assert_eq!(content, default_rubric(category));
        }

        // 改文件内容（不改代码）后读取应得到新规则。
        let tech_path = store.path_for(NewsCategory::Tech);
        std::fs::write(&tech_path, "# 自定义科技标准\n只给 10 分\n").expect("edit rubric");
        let loaded = store.load_or_default(NewsCategory::Tech);
        assert!(loaded.contains("自定义科技标准"));
        // 其它分类不受影响。
        assert_eq!(
            store.load_or_default(NewsCategory::China),
            default_rubric(NewsCategory::China)
        );
    }
}
