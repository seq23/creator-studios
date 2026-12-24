"""One take of the story song with the maker's ACE-Step 1.5 turbo (2B) on CPU, planner off."""
import json
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).parent


def status_gb(field):
    for line in Path("/proc/self/status").read_text().splitlines():
        if line.startswith(field + ":"):
            return int(line.split()[1]) / 1e6
    return 0.0


def watch(peak, stop):
    while not stop.wait(2):
        peak["ram_plus_swap"] = max(peak["ram_plus_swap"], status_gb("VmRSS") + status_gb("VmSwap"))
        peak["swap"] = max(peak["swap"], status_gb("VmSwap"))


def main():
    name, maker_dir, out_dir = sys.argv[1], Path(sys.argv[2]).resolve(), Path(sys.argv[3])
    cfg = json.loads((HERE / "song.json").read_text())
    take = cfg["takes"][name]
    out_dir.mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(maker_dir))

    import soundfile as sf
    from acestep.handler import AceStepHandler
    from acestep.inference import GenerationConfig, GenerationParams, generate_music
    from acestep.llm_inference import LLMHandler

    # The stock check also demands the 3.8 GB planner model and, if it is missing,
    # downloads the whole repo unpinned. We fetched exactly what we load, pinned.
    AceStepHandler._ensure_models_present = lambda self, **kwargs: None

    peak = {"ram_plus_swap": 0.0, "swap": 0.0}
    stop = threading.Event()
    threading.Thread(target=watch, args=(peak, stop), daemon=True).start()

    started = time.time()
    dit = AceStepHandler()
    message, ok = dit.initialize_service(
        project_root=str(maker_dir),
        config_path="acestep-v15-turbo",
        device="cpu",
        use_flash_attention=False,
        use_mlx_dit=False,
    )
    print(message)
    if not ok:
        sys.exit("INIT_FAILED")
    loaded = time.time()

    # A take in halves: the second half is given the first as its voice reference.
    parts = take.get("halves") or [take]
    reference = None
    for number, part in enumerate(parts, 1):
        stem = f"{name}-h{number}" if len(parts) > 1 else name
        # The maker returns None, and carries on with no voice reference, if it cannot read the file.
        if reference and dit.process_reference_audio(reference) is None:
            sys.exit("REFERENCE_UNREAD")
        params = GenerationParams(
            task_type="text2music",
            caption=take["prompt"],
            lyrics=(HERE / part["lyrics"]).read_text(),
            reference_audio=reference,
            vocal_language="en",
            bpm=take["bpm"],
            keyscale=take["key"],
            timesignature="4",
            duration=part["seconds"],
            inference_steps=8,
            shift=3.0,
            seed=take["seed"],
            thinking=False,
            use_cot_metas=False,
            use_cot_caption=False,
            use_cot_language=False,
        )
        config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[take["seed"]], allow_lm_batch=False)
        began = time.time()
        result = generate_music(dit, LLMHandler(), params, config, save_dir=None)
        if not result.success or not result.audios or result.audios[0].get("tensor") is None:
            print(result.status_message)
            sys.exit(f"GENERATION_FAILED {result.error}")

        audio = result.audios[0]["tensor"]
        rate = result.audios[0].get("sample_rate", 48000)
        sf.write(out_dir / f"{stem}.flac", audio.numpy().T, rate, subtype="PCM_24")
        meta = {
            "take": stem,
            **{key: value for key, value in take.items() if key != "halves"},
            **part,
            "voice_reference": Path(reference).name if reference else None,
            "model": "acestep-v15-turbo, no planner model, CPU float32",
            "code": cfg["code"],
            "weights": cfg["weights"],
            "steps": 8,
            "shift": 3.0,
            "made_utc": time.strftime("%Y-%m-%d %H:%M", time.gmtime()),
            "audio_seconds": round(audio.shape[-1] / rate, 2),
            "load_seconds": round(loaded - started),
            "make_seconds": round(time.time() - began),
            "peak_ram_plus_swap_gb": round(max(peak["ram_plus_swap"], status_gb("VmHWM")), 1),
            "peak_swap_gb": round(peak["swap"], 1),
        }
        (out_dir / f"{stem}.json").write_text(json.dumps(meta, indent=1))
        print("RESULT " + json.dumps(meta))
        reference = str((out_dir / f"{stem}.flac").resolve())
    stop.set()


if __name__ == "__main__":
    main()
