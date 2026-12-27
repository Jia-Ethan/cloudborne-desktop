//! Receive only the two attachment formats produced by the usage handlers.
//! The server-provided Content-Disposition never determines a local path.
use super::{Client, Other, Unauth401};
use crate::error::{Error, Result};
use crate::lang::tr;
use reqwest::{header::CONTENT_TYPE, RequestBuilder, Response};

pub(crate) const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;

fn too_large() -> Error {
    Error::Api(tr("导出文件超过 50 MiB", "Export exceeds 50 MiB.").into())
}

async fn bounded_bytes(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|len| len > limit as u64) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| Error::from_reqwest(e))? {
        if chunk.len() > limit - bytes.len() {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl Client {
    async fn export(&self, request: RequestBuilder, mime: &str) -> Result<Vec<u8>> {
        let response = self.send_no_redirect_request(request).await.map_err(Error::from_reqwest)?;
        let status = response.status();
        let banned = response
            .headers()
            .get("x-security-guard")
            .is_some_and(|v| v == "ip_banned");
        let attachment = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .is_some_and(|v| v.trim().eq_ignore_ascii_case(mime));
        let bytes = bounded_bytes(response, MAX_EXPORT_BYTES).await?;
        if status == reqwest::StatusCode::OK && attachment {
            return Ok(bytes);
        }
        if status.is_server_error() {
            return Err(Error::RelayUnavailable(status.as_u16()));
        }
        // Preserve the usual 401 refresh and coded errors without ever
        // writing an error envelope or a login page to disk.
        match Self::decode_response::<serde_json::Value>(status, banned, &String::from_utf8_lossy(&bytes)) {
            Err(Unauth401(_)) => Err(Error::Unauthorized),
            Err(Other(e)) => Err(e),
            Ok(_) => Err(Error::Api(tr("导出文件格式不符", "Unexpected export format.").into())),
        }
    }

    pub async fn usage_export_csv(
        &self,
        access: &str,
        start: &str,
        end: &str,
        key: Option<i64>,
        timezone: &str,
    ) -> Result<Vec<u8>> {
        let mut req = self
            .no_redirect_http()
            .get(self.url("/api/v1/usage/export"))
            .query(&[("start_date", start), ("end_date", end), ("timezone", timezone)])
            .bearer_auth(access);
        if let Some(id) = key {
            req = req.query(&[("api_key_id", id)]);
        }
        self.export(req, "text/csv").await
    }

    pub async fn usage_monthly_statement_export(&self, access: &str, month: &str, timezone: &str) -> Result<Vec<u8>> {
        let req = self
            .no_redirect_http()
            .get(self.url("/api/v1/usage/monthly-statement"))
            .query(&[("month", month), ("format", "markdown"), ("timezone", timezone)])
            .bearer_auth(access);
        self.export(req, "text/markdown").await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::test_relay::{read_request, serve};
    use tokio::{io::AsyncWriteExt, net::TcpListener};

    async fn attachments(responses: Vec<String>) -> (Client, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut seen = vec![];
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                seen.push(read_request(&mut stream).await);
                stream
                    .write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n{response}").as_bytes())
                    .await
                    .unwrap();
            }
            seen
        });
        (Client::new(&origin, &origin, "test").unwrap(), server)
    }

    #[tokio::test]
    async fn usage_download_queries_preserve_attachment_bytes_and_reject_html() {
        let (client, seen) = attachments(vec![
            "Content-Type: text/csv; charset=utf-8\r\nContent-Disposition: attachment; filename=../../bad\r\n\r\n\u{feff}a,b\r\n".into(),
            "Content-Type: text/markdown\r\n\r\n# 月结单".into(),
            "Content-Type: text/html\r\n\r\n<html>".into(),
        ]).await;
        let csv = client
            .usage_export_csv("test", "2026-12-01", "2026-12-14", Some(9), "Asia/Shanghai")
            .await
            .unwrap();
        assert_eq!(csv, "\u{feff}a,b\r\n".as_bytes());
        assert_eq!(
            client
                .usage_monthly_statement_export("test", "2026-12", "UTC")
                .await
                .unwrap(),
            "# 月结单".as_bytes()
        );
        assert!(client.usage_export_csv("test", "a", "b", None, "UTC").await.is_err());
        let seen = seen.await.unwrap();
        assert!(seen[0].starts_with(
            "GET /api/v1/usage/export?start_date=2026-12-01&end_date=2026-12-14&timezone=Asia%2FShanghai&api_key_id=9 "
        ));
        assert!(seen[1].starts_with("GET /api/v1/usage/monthly-statement?month=2026-12&format=markdown&timezone=UTC "));
        assert!(!seen[2].contains("api_key_id"));
        assert!(seen.iter().all(|r| r.contains("authorization: Bearer test")));
    }

    #[tokio::test]
    async fn declared_and_chunked_attachments_obey_the_size_limit() {
        let (client, seen) = attachments(vec![
            format!(
                "Content-Length: {}\r\nContent-Type: text/csv\r\n\r\n",
                MAX_EXPORT_BYTES + 1
            ),
            "Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n".into(),
        ])
        .await;
        let err = client
            .usage_export_csv("test", "a", "b", None, "UTC")
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), too_large().to_string());
        let resp = client.http().get(client.url("/")).send().await.unwrap();
        assert_eq!(
            bounded_bytes(resp, 4).await.unwrap_err().to_string(),
            too_large().to_string()
        );
        assert_eq!(seen.await.unwrap().len(), 2);
        let (origin, seen) = serve(vec![
            ("401 Unauthorized", "{}".into()),
            ("403 Forbidden", "restricted".into()),
        ])
        .await;
        let client = Client::new(&origin, &origin, "test").unwrap();
        assert!(matches!(
            client.usage_monthly_statement_export("test", "a", "UTC").await,
            Err(Error::Unauthorized)
        ));
        assert!(
            matches!(client.usage_monthly_statement_export("test","a","UTC").await, Err(Error::Coded{code,..}) if code=="IP_BLOCKED")
        );
        assert_eq!(seen.await.unwrap().len(), 2);
    }
}
