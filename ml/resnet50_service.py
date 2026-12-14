"""TozaPulse ResNet-50 Vision & Proof-of-Work Microservice.

Run locally or via Docker:
  uvicorn resnet50_service:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import base64
import io
import os
import re
from typing import List, Optional

import torch
import torch.nn.functional as F
from fastapi import FastAPI, HTTPException
from PIL import Image
from pydantic import BaseModel
from torchvision.models import ResNet50_Weights, resnet50

app = FastAPI(title="TozaPulse ResNet-50 Service", version="2.0.0")

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
WEIGHTS = ResNet50_Weights.DEFAULT
MODEL = resnet50(weights=WEIGHTS).to(DEVICE)
MODEL.eval()
PREPROCESS = WEIGHTS.transforms()
CATEGORIES: List[str] = WEIGHTS.meta["categories"]

# Extract 2048-dim penultimate embedding hook
_FEATURE_EXTRACTOR = torch.nn.Sequential(*list(MODEL.children())[:-1]).to(DEVICE)
_FEATURE_EXTRACTOR.eval()

RULES = [
    (re.compile(r"ashcan|trash|garbage|plastic bag|water bottle|carton|pop bottle", re.I), "waste", "household", True, 45),
    (re.compile(r"barrel|drum|oil|chemical|battery|gas mask", re.I), "waste", "hazardous", True, 82),
    (re.compile(r"brick|tile|stone wall|lumber|wheelbarrow|shovel", re.I), "waste", "construction", True, 55),
    (re.compile(r"manhole|pavement|street|crosswalk|highway", re.I), "road_damage", "curb_damage", True, 58),
    (re.compile(r"spotlight|lamp|lantern|traffic light|beacon", re.I), "street_lighting", "lamp_out", True, 54),
    (re.compile(r"sewer|fountain|canal|stream", re.I), "drainage", "clogged_aryk", True, 48),
    (re.compile(r"park bench|log|stump|tree", re.I), "green_space", "fallen_tree", True, 44),
    (re.compile(r"monitor|screen|laptop|keyboard|web site|comic|menu", re.I), "waste", "unknown", False, 15),
]


class ClassifyRequest(BaseModel):
    image_base64: str
    mime: Optional[str] = "image/jpeg"


class CompareRequest(BaseModel):
    before_base64: str
    after_base64: str
    before_mime: Optional[str] = "image/jpeg"
    after_mime: Optional[str] = "image/jpeg"


def decode_image(raw_b64: str) -> Image.Image:
    try:
        if "," in raw_b64:
            raw_b64 = raw_b64.split(",", 1)[1]
        data = base64.b64decode(raw_b64)
        return Image.open(io.BytesIO(data)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid image payload: {exc}") from exc


@app.get("/health")
def health():
    return {"ok": True, "model": "resnet-50", "device": DEVICE}


@app.post("/classify")
def classify(req: ClassifyRequest):
    img = decode_image(req.image_base64)
    tensor = PREPROCESS(img).unsqueeze(0).to(DEVICE)
    with torch.no_grad():
        logits = MODEL(tensor)
        probs = F.softmax(logits, dim=1)[0]
        top_probs, top_indices = torch.topk(probs, k=5)

    top_labels = [
        {"label": CATEGORIES[int(idx)], "score": round(float(score), 4)}
        for score, idx in zip(top_probs, top_indices)
    ]

    domain, issue_type, valid, severity_hint = "waste", "unknown", True, 35
    reason = f"ResNet-50 top class: {top_labels[0]['label']}"
    for item in top_labels:
        matched = False
        for pattern, d, t, is_valid, sev in RULES:
            if pattern.search(item["label"]):
                domain, issue_type, valid, severity_hint = d, t, is_valid, sev
                reason = (
                    f"ResNet-50 match: {item['label']}"
                    if is_valid
                    else f"ResNet-50 flagged non-civic subject: {item['label']}"
                )
                matched = True
                break
        if matched:
            break

    top_score = top_labels[0]["score"]
    size = "medium" if top_score >= 0.45 else "unknown"

    return {
        "model": "resnet-50",
        "domain": domain,
        "type": issue_type,
        "size": size,
        "is_valid_issue": valid,
        "confidence": round(max(0.25, min(0.99, top_score)), 2),
        "severity_hint": severity_hint,
        "top_labels": top_labels,
        "validation_reason": reason,
    }


@app.post("/compare-proof")
def compare_proof(req: CompareRequest):
    before_img = decode_image(req.before_base64)
    after_img = decode_image(req.after_base64)
    t_before = PREPROCESS(before_img).unsqueeze(0).to(DEVICE)
    t_after = PREPROCESS(after_img).unsqueeze(0).to(DEVICE)
    with torch.no_grad():
        emb_before = _FEATURE_EXTRACTOR(t_before).flatten(1)
        emb_after = _FEATURE_EXTRACTOR(t_after).flatten(1)
        similarity = float(F.cosine_similarity(emb_before, emb_after).item())

    # Identical or near-identical images fail anti-fraud; moderately similar scene with clear visual delta passes
    same_photo = similarity > 0.985
    same_scene_changed = 0.35 <= similarity <= 0.96
    return {
        "model": "resnet-50",
        "cosine_similarity": round(similarity, 4),
        "issue_resolved": same_scene_changed and not same_photo,
        "score": round(max(0.0, min(1.0, 1.0 - abs(0.68 - similarity))), 2),
        "reason": (
            "Before and after photos are virtually identical."
            if same_photo
            else f"ResNet-50 scene similarity {similarity:.2f} confirms visual change."
        ),
    }
