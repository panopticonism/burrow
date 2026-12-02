//! Gzip the app's own scripts and styles (web/*.js, web/*.css) at build time, with the system's
//! `gzip`, so the server can send them compressed without a compression library. Without `gzip`
//! on the build machine the list is empty and everything is sent as is.

use std::fs;
use std::path::Path;
use std::process::Command;

fn gzip(src: &Path) -> Option<Vec<u8>> {
    // -n: no name or time in the header, so the same input always gives the same bytes
    for args in [&["-9", "-n", "-c"][..], &["-9", "-c"][..]] {
        if let Ok(o) = Command::new("gzip").args(args).arg(src).output()
            && o.status.success()
            && !o.stdout.is_empty()
        {
            return Some(o.stdout);
        }
    }
    None
}

fn main() {
    let out = std::env::var("OUT_DIR").unwrap();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=web");
    let mut names: Vec<String> = fs::read_dir("web")
        .map(|d| d.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    names.sort();
    let mut list = String::new();
    for n in names {
        if !(n.ends_with(".js") || n.ends_with(".css")) || n == "sw.js" {
            continue;
        }
        let src = Path::new("web").join(&n);
        println!("cargo:rerun-if-changed={}", src.display());
        let Some(gz) = gzip(&src) else { continue };
        fs::write(Path::new(&out).join(format!("{n}.gz")), gz).unwrap();
        list.push_str(&format!("    (\"{n}\", include_bytes!(concat!(env!(\"OUT_DIR\"), \"/{n}.gz\"))),\n"));
    }
    fs::write(Path::new(&out).join("gz.rs"), format!("pub static GZ: &[(&str, &[u8])] = &[\n{list}];\n")).unwrap();
}
