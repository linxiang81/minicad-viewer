#!/bin/bash
set -e
cd ~/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm
python3 - <<'PY'
from pathlib import Path
h=Path('facade/include/occt_kernel.h')
s=h.read_text()
s=s.replace('/// Arena-based OCCT kernel — full brepjs KernelAdapter coverage.\n', 'struct StepNamedData {\n    uint32_t shapeId = 0;\n    std::vector<std::string> rootNames;\n    std::vector<int> faceRoots;\n    std::vector<int> edgeRoots;\n};\n\n/// Arena-based OCCT kernel — full brepjs KernelAdapter coverage.\n')
s=s.replace('    uint32_t importStep(const std::string& data);\n', '    uint32_t importStep(const std::string& data);\n    StepNamedData importStepNamed(const std::string& data);\n')
h.write_text(s)
b=Path('facade/generated/bindings.cpp')
s=b.read_text()
s=s.replace('    // MeshData\n', '    register_vector<std::string>("VectorString");\n\n    value_object<StepNamedData>("StepNamedData")\n        .field("shapeId", &StepNamedData::shapeId)\n        .field("rootNames", &StepNamedData::rootNames)\n        .field("faceRoots", &StepNamedData::faceRoots)\n        .field("edgeRoots", &StepNamedData::edgeRoots);\n\n    // MeshData\n')
s=s.replace('        .function("importStep", &OcctKernel::importStep)\n', '        .function("importStep", &OcctKernel::importStep)\n        .function("importStepNamed", &OcctKernel::importStepNamed)\n')
b.write_text(s)
k=Path('facade/generated/kernel.cpp')
s=k.read_text().replace('#include <STEPControl_Reader.hxx>\n', '#include <STEPControl_Reader.hxx>\n#include <StepBasic_ProductDefinition.hxx>\n#include <StepBasic_ProductDefinitionFormation.hxx>\n#include <StepBasic_Product.hxx>\n#include <StepData_StepModel.hxx>\n#include <TCollection_HAsciiString.hxx>\n')
needle='uint32_t OcctKernel::fromBREP(const std::string& data) {'
impl='''StepNamedData OcctKernel::importStepNamed(const std::string& data) {
    try {
        STEPControl_Reader reader;
        FILE* f = fopen("/tmp/import.step", "w");
        if (!f) throw std::runtime_error("importStepNamed: cannot create temp file");
        fwrite(data.c_str(), 1, data.size(), f);
        fclose(f);
        if (reader.ReadFile("/tmp/import.step") != IFSelect_RetDone)
            throw std::runtime_error("importStepNamed: failed to read STEP data");
        const int rootCount = reader.NbRootsForTransfer();
        reader.TransferRoots();
        const int shapeCount = reader.NbShapes();
        if (shapeCount == 0) throw std::runtime_error("importStepNamed: no shapes found");

        StepNamedData result;
        result.rootNames.resize(shapeCount);
        auto model = reader.StepModel();
        std::vector<std::string> products;
        if (!model.IsNull()) {
            for (int i = 1; i <= model->NbEntities(); ++i) {
                auto definition = occ::down_cast<StepBasic_ProductDefinition>(model->Entity(i));
                if (definition.IsNull()) continue;
                auto formation = definition->Formation();
                if (formation.IsNull()) continue;
                auto product = formation->OfProduct();
                if (product.IsNull()) continue;
                auto name = product->Name();
                products.emplace_back(name.IsNull() ? "" : name->ToCString());
            }
        }
        if (rootCount == shapeCount && products.size() == static_cast<size_t>(shapeCount))
            result.rootNames = products;

        BRep_Builder builder;
        TopoDS_Compound compound;
        builder.MakeCompound(compound);
        std::vector<TopoDS_Shape> roots;
        roots.reserve(shapeCount);
        for (int i = 1; i <= shapeCount; ++i) {
            roots.push_back(reader.Shape(i));
            builder.Add(compound, roots.back());
        }
        result.shapeId = store(compound);

        NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> allFaces, allEdges;
        TopExp::MapShapes(compound, TopAbs_FACE, allFaces);
        TopExp::MapShapes(compound, TopAbs_EDGE, allEdges);
        result.faceRoots.assign(allFaces.Extent(), -1);
        result.edgeRoots.assign(allEdges.Extent(), -1);
        for (int root = 0; root < shapeCount; ++root) {
            NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> faces, edges;
            TopExp::MapShapes(roots[root], TopAbs_FACE, faces);
            TopExp::MapShapes(roots[root], TopAbs_EDGE, edges);
            for (int i = 1; i <= faces.Extent(); ++i) {
                int index = allFaces.FindIndex(faces.FindKey(i));
                if (index > 0) result.faceRoots[index - 1] = root;
            }
            for (int i = 1; i <= edges.Extent(); ++i) {
                int index = allEdges.FindIndex(edges.FindKey(i));
                if (index > 0) result.edgeRoots[index - 1] = root;
            }
        }
        return result;
    } catch (const Standard_Failure& e) {
        throw std::runtime_error(std::string("importStepNamed: ") + e.what());
    }
}

'''
assert needle in s
k.write_text(s.replace(needle, impl+needle))
PY
