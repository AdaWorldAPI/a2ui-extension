// a2ui-server/src/main.rs
//
// Rust backend for A2UI — serves 64-bit frames over gRPC-Web,
// queries Neo4j, and optionally casts remote desktop.
//
// Dependencies (Cargo.toml):
//   tonic = { version = "0.12", features = ["tls"] }
//   tonic-web = "0.12"
//   tonic-reflection = "0.12"
//   prost = "0.13"
//   tokio = { version = "1", features = ["full"] }
//   neo4rs = "0.8"
//   tower-http = { version = "0.5", features = ["cors"] }
//   tracing = "0.1"
//   tracing-subscriber = "0.3"

use tonic::{transport::Server, Request, Response, Status, Streaming};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use std::sync::Arc;

// Generated from proto/a2ui.proto
pub mod a2ui {
    tonic::include_proto!("a2ui");
}

use a2ui::a2_ui_server::{A2Ui, A2UiServer};
use a2ui::*;

// ═══════════════════════════════════════════════════════════════
// Neo4j Connection Pool
// ═══════════════════════════════════════════════════════════════

struct Neo4jPool {
    graph: neo4rs::Graph,
}

impl Neo4jPool {
    async fn new(uri: &str, user: &str, pass: &str) -> Result<Self, neo4rs::Error> {
        let config = neo4rs::ConfigBuilder::default()
            .uri(uri)
            .user(user)
            .password(pass)
            .build()
            .unwrap();
        let graph = neo4rs::Graph::connect(config).await?;
        Ok(Self { graph })
    }

    async fn cypher(&self, query: &str, params: &[(String, String)]) -> Result<CypherEnvelope, Status> {
        let mut q = neo4rs::query(query);
        for (k, v) in params {
            q = q.param(k.as_str(), v.as_str());
        }

        let mut result = self.graph.execute(q).await
            .map_err(|e| Status::internal(format!("Neo4j error: {}", e)))?;

        let mut nodes = Vec::new();
        let mut edges = Vec::new();
        let mut rows = Vec::new();

        while let Ok(Some(row)) = result.next().await {
            // Extract nodes and relationships from row
            // (simplified — real impl would inspect BoltType)
            if let Ok(node) = row.get::<neo4rs::Node>("n") {
                nodes.push(CypherNode {
                    id: node.id() as i64,
                    labels: node.labels().iter().map(|l| l.to_string()).collect(),
                    properties: extract_props(&node),
                    receptor: prop_str(&node, "receptor"),
                    mcclelland_stage: prop_str(&node, "mcclelland_stage"),
                    rubicon_phase: prop_str(&node, "rubicon_phase"),
                    qualia_mask: prop_str(&node, "qualia_mask"),
                    exposure_level: node.get::<f64>("exposure_level").unwrap_or(0.0) as f32,
                    node_function: prop_str(&node, "node_function"),
                });
            }
            if let Ok(rel) = row.get::<neo4rs::Relation>("r") {
                edges.push(CypherEdge {
                    id: rel.id() as i64,
                    r#type: rel.typ().to_string(),
                    start_node: rel.start_node_id() as i64,
                    end_node: rel.end_node_id() as i64,
                    properties: Default::default(),
                    edge_function: String::new(),
                    leverage_direction: String::new(),
                    flow_type: String::new(),
                    opacity: 3.0,
                    phase: String::new(),
                    motive: String::new(),
                });
            }
        }

        Ok(CypherEnvelope {
            nodes,
            edges,
            rows,
            hint: RenderHint::RenderAuto as i32,
            meta: Default::default(),
            cam_fingerprint: 0, // TODO: dragonfly integration
        })
    }
}

fn extract_props(node: &neo4rs::Node) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    if let Ok(name) = node.get::<String>("name") {
        map.insert("name".into(), name);
    }
    map
}

fn prop_str(node: &neo4rs::Node, key: &str) -> String {
    node.get::<String>(key).unwrap_or_default()
}

// ═══════════════════════════════════════════════════════════════
// gRPC Service Implementation
// ═══════════════════════════════════════════════════════════════

struct A2UIService {
    neo4j: Arc<Neo4jPool>,
}

#[tonic::async_trait]
impl A2Ui for A2UIService {
    type StreamStream = ReceiverStream<Result<A2UiFrame, Status>>;
    type CypherQueryStream = ReceiverStream<Result<CypherEnvelope, Status>>;
    type CastStream = ReceiverStream<Result<CasterFrame, Status>>;

    /// Bidirectional 64-bit frame stream
    async fn stream(
        &self,
        request: Request<Streaming<A2UiFrame>>,
    ) -> Result<Response<Self::StreamStream>, Status> {
        let mut inbound = request.into_inner();
        let (tx, rx) = mpsc::channel(128);

        // Spawn frame processor
        tokio::spawn(async move {
            while let Ok(Some(frame)) = inbound.message().await {
                let bits = frame.frame;
                let buttons = (bits >> 32) as u32;
                let _behaviors = bits as u32;

                // Route buttons → behaviors
                let mut response_bits: u64 = 0;

                // Example: EXEC (bit 63) → LOADING (bit 16) + DATA_READY (bit 6)
                if buttons & (1 << 31) != 0 {  // BTN_EXEC (63 - 32 = bit 31 in u32)
                    response_bits |= (1 << 16) | (1 << 6);
                }

                // Heartbeat → ACK
                if bits & (1 << 1) != 0 {  // BHV_HEARTBEAT
                    response_bits |= 1;  // BHV_ACK
                }

                let response = A2UiFrame {
                    frame: response_bits,
                    seq: frame.seq,
                    payload: None,
                    ts: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_micros() as u64,
                };

                if tx.send(Ok(response)).await.is_err() {
                    break;
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    /// Cypher query → streaming envelopes
    async fn cypher_query(
        &self,
        request: Request<CypherRequest>,
    ) -> Result<Response<Self::CypherQueryStream>, Status> {
        let req = request.into_inner();
        let neo4j = self.neo4j.clone();
        let (tx, rx) = mpsc::channel(16);

        tokio::spawn(async move {
            let params: Vec<(String, String)> = req.params.into_iter().collect();
            match neo4j.cypher(&req.cypher, &params).await {
                Ok(mut envelope) => {
                    // Apply render hint from request
                    envelope.hint = req.hint;
                    let _ = tx.send(Ok(envelope)).await;
                }
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    /// Caster: remote desktop stream
    async fn cast(
        &self,
        _request: Request<Streaming<CasterFrame>>,
    ) -> Result<Response<Self::CastStream>, Status> {
        let (_tx, rx) = mpsc::channel(128);
        // TODO: integrate with screen capture
        // For now, just establish the stream
        Ok(Response::new(ReceiverStream::new(rx)))
    }

    /// Handshake
    async fn handshake(
        &self,
        _request: Request<ClientCapabilities>,
    ) -> Result<Response<ServerCapabilities>, Status> {
        Ok(Response::new(ServerCapabilities {
            version: 1,
            caster_available: true,
            cam_available: true,
            databases: vec!["neo4j".into(), "aiwar".into()],
            session_id: rand::random::<u64>(),
        }))
    }
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::init();

    let neo4j = Arc::new(
        Neo4jPool::new(
            &std::env::var("NEO4J_URI").unwrap_or_else(|_| "bolt://localhost:7687".into()),
            &std::env::var("NEO4J_USER").unwrap_or_else(|_| "neo4j".into()),
            &std::env::var("NEO4J_PASSWORD").unwrap_or_else(|_| "password".into()),
        )
        .await?,
    );

    let service = A2UIService { neo4j };

    let addr = "0.0.0.0:50051".parse()?;
    tracing::info!("A2UI server listening on {}", addr);

    // gRPC-Web wrapper + CORS for Chrome extension
    let grpc_web = tonic_web::enable(A2UiServer::new(service));

    Server::builder()
        .accept_http1(true)  // Required for gRPC-Web
        .add_service(grpc_web)
        .serve(addr)
        .await?;

    Ok(())
}
